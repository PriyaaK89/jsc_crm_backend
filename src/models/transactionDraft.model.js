// models/transactionDraft.model.js — NEW (transaction drafts, Dec 2026)
// All SQL for transaction_drafts and transaction_draft_attachments.
// Every function takes the connection (or pool) to run on, so callers decide the transaction.

const LIST_COLUMNS = `
  d.id, d.transaction_type, d.status, d.party_ledger_id, d.party_name,
  DATE_FORMAT(d.voucher_date, '%Y-%m-%d') AS voucher_date, d.total_amount, d.summary,
  d.version, d.created_by, cu.name AS created_by_name, d.updated_by, uu.name AS updated_by_name,
  d.created_at, d.updated_at,
  d.posted_reference_table, d.posted_reference_id, d.posted_voucher_no, d.posted_by,
  pu.name AS posted_by_name, d.posted_at,
  d.discarded_by, du.name AS discarded_by_name, d.discarded_at, d.discard_reason`;

const USER_JOINS = `
  LEFT JOIN users cu ON cu.id = d.created_by
  LEFT JOIN users uu ON uu.id = d.updated_by
  LEFT JOIN users pu ON pu.id = d.posted_by
  LEFT JOIN users du ON du.id = d.discarded_by`;

// ------------------------------------------------------------------ drafts

const insertDraft = async (conn, d) => {
  const [r] = await conn.query(
    `INSERT INTO transaction_drafts
       (transaction_type, status, client_request_key, party_ledger_id, party_name, voucher_date,
        total_amount, summary, form_state, form_state_version, version, created_by, updated_by)
     VALUES (?, 'DRAFT', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    [d.transaction_type, d.client_request_key, d.party_ledger_id, d.party_name, d.voucher_date,
      d.total_amount, d.summary, d.form_state, d.form_state_version, d.user_id, d.user_id],
  );
  return r.insertId;
};

const findByClientKey = async (conn, userId, key) => {
  const [rows] = await conn.query(
    `SELECT id FROM transaction_drafts WHERE created_by = ? AND client_request_key = ? LIMIT 1`,
    [userId, key],
  );
  return rows[0] || null;
};

// plain read (no lock)
const getDraftRow = async (conn, id) => {
  const [rows] = await conn.query(`SELECT * FROM transaction_drafts WHERE id = ?`, [id]);
  return rows[0] || null;
};

// read and lock the row until the caller's transaction ends
const lockDraftRow = async (conn, id) => {
  const [rows] = await conn.query(`SELECT * FROM transaction_drafts WHERE id = ? FOR UPDATE`, [id]);
  return rows[0] || null;
};

const getDraftDetail = async (conn, id) => {
  const [rows] = await conn.query(
    `SELECT ${LIST_COLUMNS}, d.form_state, d.form_state_version
       FROM transaction_drafts d ${USER_JOINS}
      WHERE d.id = ?`,
    [id],
  );
  return rows[0] || null;
};

const updateDraft = async (conn, id, expectedVersion, d) => {
  const [r] = await conn.query(
    `UPDATE transaction_drafts
        SET party_ledger_id = ?, party_name = ?, voucher_date = ?, total_amount = ?, summary = ?,
            form_state = ?, form_state_version = ?, updated_by = ?, version = version + 1
      WHERE id = ? AND status = 'DRAFT' AND version = ?`,
    [d.party_ledger_id, d.party_name, d.voucher_date, d.total_amount, d.summary,
      d.form_state, d.form_state_version, d.user_id, id, expectedVersion],
  );
  return r.affectedRows;
};

const discardDraft = async (conn, id, userId, reason) => {
  const [r] = await conn.query(
    `UPDATE transaction_drafts
        SET status = 'DISCARDED', discarded_by = ?, discarded_at = CURRENT_TIMESTAMP,
            discard_reason = ?, updated_by = ?, version = version + 1
      WHERE id = ? AND status = 'DRAFT'`,
    [userId, reason, userId, id],
  );
  return r.affectedRows;
};

const markPosted = async (conn, id, p) => {
  const [r] = await conn.query(
    `UPDATE transaction_drafts
        SET status = 'POSTED', posted_reference_table = ?, posted_reference_id = ?,
            posted_voucher_no = ?, posted_by = ?, posted_at = CURRENT_TIMESTAMP,
            updated_by = ?, version = version + 1
      WHERE id = ? AND status = 'DRAFT'`,
    [p.table, p.referenceId, p.voucherNo, p.userId, p.userId, id],
  );
  return r.affectedRows;
};

// list + count with the same filters
const buildListWhere = (f) => {
  const where = [];
  const params = [];
  if (f.ownerId) { where.push("d.created_by = ?"); params.push(f.ownerId); }
  if (f.transactionType) { where.push("d.transaction_type = ?"); params.push(f.transactionType); }
  if (f.status) { where.push("d.status = ?"); params.push(f.status); }
  if (f.fromDate) { where.push("d.voucher_date >= ?"); params.push(f.fromDate); }
  if (f.toDate) { where.push("d.voucher_date <= ?"); params.push(f.toDate); }
  if (f.search) {
    const like = `%${f.search}%`;
    where.push("(d.party_name LIKE ? OR d.summary LIKE ? OR d.posted_voucher_no LIKE ? OR CAST(d.id AS CHAR) = ?)");
    params.push(like, like, like, f.search);
  }
  return { sql: where.length ? `WHERE ${where.join(" AND ")}` : "", params };
};

const listDrafts = async (conn, f) => {
  const w = buildListWhere(f);
  const [rows] = await conn.query(
    `SELECT ${LIST_COLUMNS},
            (SELECT COUNT(*) FROM transaction_draft_attachments a
              WHERE a.draft_id = d.id AND a.status IN ('ACTIVE', 'LINKED')) AS attachment_count
       FROM transaction_drafts d ${USER_JOINS}
       ${w.sql}
      ORDER BY d.updated_at DESC, d.id DESC
      LIMIT ? OFFSET ?`,
    [...w.params, f.limit, f.offset],
  );
  const [[c]] = await conn.query(`SELECT COUNT(*) AS total FROM transaction_drafts d ${w.sql}`, w.params);
  return { rows, total: Number(c.total) };
};

// ------------------------------------------------------------------ attachments

const insertAttachment = async (conn, a) => {
  const [r] = await conn.query(
    `INSERT INTO transaction_draft_attachments
       (draft_id, field_name, file_path, original_name, mime_type, size_bytes, status, uploaded_by)
     VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`,
    [a.draft_id, a.field_name, a.file_path, a.original_name, a.mime_type, a.size_bytes, a.user_id],
  );
  return r.insertId;
};

const activeAttachments = async (conn, draftId, { lock = false } = {}) => {
  const [rows] = await conn.query(
    `SELECT * FROM transaction_draft_attachments
      WHERE draft_id = ? AND status = 'ACTIVE' ORDER BY id ${lock ? "FOR UPDATE" : ""}`,
    [draftId],
  );
  return rows;
};

// the files to show for a draft: ACTIVE while it is a draft, LINKED once posted
const visibleAttachments = async (conn, draftId) => {
  const [rows] = await conn.query(
    `SELECT id, field_name, file_path, original_name, mime_type, size_bytes, status, uploaded_at
       FROM transaction_draft_attachments
      WHERE draft_id = ? AND status IN ('ACTIVE', 'LINKED') ORDER BY id`,
    [draftId],
  );
  return rows;
};

const setAttachmentStatus = async (conn, id, status, link = {}) => {
  await conn.query(
    `UPDATE transaction_draft_attachments
        SET status = ?, status_changed_at = CURRENT_TIMESTAMP,
            linked_reference_table = ?, linked_reference_id = ?
      WHERE id = ?`,
    [status, link.table || null, link.referenceId || null, id],
  );
};

const markObjectDeleted = async (conn, id) => {
  await conn.query(
    `UPDATE transaction_draft_attachments SET object_deleted_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [id],
  );
};

// true when a voucher, or a LINKED draft file, points to this MinIO path
const isPathInUse = async (conn, path, voucherFileColumns) => {
  for (const [table, column] of voucherFileColumns) {
    const [rows] = await conn.query(`SELECT 1 FROM \`${table}\` WHERE \`${column}\` = ? LIMIT 1`, [path]);
    if (rows.length) return true;
  }
  const [linked] = await conn.query(
    `SELECT 1 FROM transaction_draft_attachments WHERE file_path = ? AND status IN ('ACTIVE', 'LINKED') LIMIT 1`,
    [path],
  );
  return linked.length > 0;
};

module.exports = {
  insertDraft, findByClientKey, getDraftRow, lockDraftRow, getDraftDetail, updateDraft, discardDraft,
  markPosted, listDrafts, insertAttachment, activeAttachments, visibleAttachments, setAttachmentStatus,
  markObjectDeleted, isPathInUse,
};

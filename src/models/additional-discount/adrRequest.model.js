// Additional Discount (ADR): requests, items, approvals, history, attachments.
const db = require("../../config/db");
const { STATUS_LABEL, IN_APPROVAL } = require("../../services/additional-discount/adrConstants");
const { assignedToUserSql } = require("../../utils/ledgerAssignment"); // NEW — several employees per ledger

const n = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
const n0 = (v) => Number(v || 0);

// ---------------------------------------------------------------- masters
// Product price snapshot: active stock item, latest opening-stock rate (same rule as the
// Price List), its unit, and the GST % (integrated_tax).
const productsByIds = async (ids, runner = db) => {
  if (!ids.length) return new Map();
  const [rows] = await runner.query(
    `SELECT si.id, si.item_name, si.unit_id AS item_unit_id, si.is_active,
            os.rate, os.per_unit_id, u.symbol AS unit_symbol,
            COALESCE((SELECT MAX(g2.integrated_tax) FROM stock_item_gst_details g2 WHERE g2.stock_item_id = si.id), 0) AS gst_percent
     FROM stock_items si
     LEFT JOIN stock_item_opening_stock os
       ON os.id = (SELECT MAX(os2.id) FROM stock_item_opening_stock os2 WHERE os2.stock_item_id = si.id)
     LEFT JOIN units u ON u.id = COALESCE(os.per_unit_id, si.unit_id)
     WHERE si.id IN (?)`,
    [ids],
  );
  return new Map(
    rows.map((r) => [
      Number(r.id),
      {
        id: Number(r.id),
        item_name: r.item_name,
        is_active: Number(r.is_active) === 1,
        rate: n0(r.rate),
        unit_id: n(r.per_unit_id) || n(r.item_unit_id),
        unit_symbol: r.unit_symbol || null,
        gst_percent: n0(r.gst_percent),
      },
    ]),
  );
};

const searchProducts = async ({ search = "", limit = 30 } = {}, runner = db) => {
  const [rows] = await runner.query(
    `SELECT si.id, si.item_name, os.rate, COALESCE(os.per_unit_id, si.unit_id) AS unit_id, u.symbol AS unit_symbol,
            COALESCE((SELECT MAX(g2.integrated_tax) FROM stock_item_gst_details g2 WHERE g2.stock_item_id = si.id), 0) AS gst_percent
     FROM stock_items si
     JOIN stock_item_opening_stock os
       ON os.id = (SELECT MAX(os2.id) FROM stock_item_opening_stock os2 WHERE os2.stock_item_id = si.id)
     LEFT JOIN units u ON u.id = COALESCE(os.per_unit_id, si.unit_id)
     WHERE si.is_active = 1 AND os.rate > 0 AND si.item_name LIKE ?
     ORDER BY si.item_name ASC
     LIMIT ?`,
    [`%${search}%`, limit],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    item_name: r.item_name,
    selling_price: n0(r.rate),
    regular_discount_per_unit: 0,
    unit_id: n(r.unit_id),
    unit_symbol: r.unit_symbol,
    gst_percent: n0(r.gst_percent),
  }));
};

// Sundry Debtors parties: own (primary or additional employee = user) or all (admin)
const searchParties = async ({ userId, all = false, search = "", limit = 50 } = {}, runner = db) => {
  const where = ["ag.group_name = 'Sundry Debtors'", "l.ledger_name LIKE ?"];
  const params = [`%${search}%`];
  if (!all) {
    const a = assignedToUserSql("l", userId);
    where.push(a.sql);
    params.push(...a.params);
  }
  const [rows] = await runner.query(
    `SELECT l.id, l.ledger_name, l.state, l.gst_no, l.employee_under, eu.name AS employee_name
     FROM ledgers l
     JOIN account_groups ag ON ag.id = l.group_id
     LEFT JOIN users eu ON eu.id = l.employee_under
     WHERE ${where.join(" AND ")}
     ORDER BY l.ledger_name ASC
     LIMIT ?`,
    [...params, limit],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    ledger_name: r.ledger_name,
    state: r.state,
    gst_no: r.gst_no,
    employee_id: n(r.employee_under),
    employee_name: r.employee_name,
  }));
};

// ---------------------------------------------------------------- request rows
const REQUEST_SELECT = `
  SELECT r.*, l.ledger_name AS party_name, l.state AS party_state, l.gst_no AS party_gst_no,
         ru.name AS requested_by_name, rjr.name AS requested_by_role,
         rsm.name AS rsm_name, fd.name AS final_decided_by_name, cb.name AS cancelled_by_name,
         crb.name AS credit_review_by_name
  FROM adr_requests r
  LEFT JOIN ledgers l ON l.id = r.party_ledger_id
  LEFT JOIN users ru ON ru.id = r.requested_by
  LEFT JOIN job_roles rjr ON rjr.id = ru.job_role_id
  LEFT JOIN users rsm ON rsm.id = r.rsm_user_id
  LEFT JOIN users fd ON fd.id = r.final_decided_by
  LEFT JOIN users cb ON cb.id = r.cancelled_by
  LEFT JOIN users crb ON crb.id = r.credit_review_by`;

const MONEY = ["gross_value", "regular_discount_value", "requested_discount_value", "approved_discount_value", "utilized_discount_value", "competitor_price"];

const shapeRequest = (r) => {
  if (!r) return null;
  const out = { ...r };
  for (const k of ["id", "requested_by", "party_ledger_id", "round_no", "rsm_user_id", "reason_id", "final_decided_by", "cancelled_by", "credit_review_by", "version"]) out[k] = n(r[k]);
  out.linked_approval_id = r.linked_approval_id === undefined ? null : n(r.linked_approval_id); // NEW (crm9)
  for (const k of MONEY) out[k] = r[k] === null || r[k] === undefined ? null : n0(r[k]);
  out.total_qty = n0(r.total_qty);
  out.rsm_skipped = Number(r.rsm_skipped) === 1;
  out.credit_review_done = Number(r.credit_review_done) === 1;
  out.status_label = STATUS_LABEL[r.status] || r.status;
  out.balance_discount_value = Math.max(0, Math.round((n0(r.approved_discount_value) - n0(r.utilized_discount_value)) * 100) / 100);
  return out;
};

const getRequest = async (id, runner = db, { lock = false } = {}) => {
  if (lock) await runner.query(`SELECT id FROM adr_requests WHERE id = ? FOR UPDATE`, [id]);
  const [rows] = await runner.query(`${REQUEST_SELECT} WHERE r.id = ?`, [id]);
  return shapeRequest(rows[0]);
};

const insertRequest = async (conn, d, prefix) => {
  const [r] = await conn.query(
    `INSERT INTO adr_requests
       (requested_by, party_ledger_id, status, reason_id, reason_text, justification,
        order_link_type, order_reference, payment_terms, payment_note,
        competitor_name, competitor_price, competitor_note)
     VALUES (?, ?, 'DRAFT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      d.requested_by,
      d.party_ledger_id,
      d.reason_id,
      d.reason_text,
      d.justification,
      d.order_link_type,
      d.order_reference,
      d.payment_terms,
      d.payment_note,
      d.competitor_name,
      d.competitor_price,
      d.competitor_note,
    ],
  );
  const id = r.insertId;
  const year = new Date(Date.now() + 5.5 * 3600000).getUTCFullYear();
  await conn.query(`UPDATE adr_requests SET request_no = ? WHERE id = ?`, [`${prefix}-${year}-${String(id).padStart(5, "0")}`, id]);
  return id;
};

// fields: { column: value } — version is always increased
const updateRequest = async (conn, id, fields) => {
  const keys = Object.keys(fields);
  const sets = keys.map((k) => `${k} = ?`);
  sets.push("version = version + 1");
  await conn.query(`UPDATE adr_requests SET ${sets.join(", ")} WHERE id = ?`, [...keys.map((k) => fields[k]), id]);
};

// ---------------------------------------------------------------- items
const ITEM_SELECT = `
  SELECT i.*, si.item_name, u.symbol AS unit_symbol
  FROM adr_request_items i
  LEFT JOIN stock_items si ON si.id = i.stock_item_id
  LEFT JOIN units u ON u.id = i.unit_id`;

const shapeItem = (i) => {
  const approvedQty = i.approved_qty === null || i.approved_qty === undefined ? null : n0(i.approved_qty);
  const used = n0(i.used_qty);
  const reserved = n0(i.reserved_qty);
  return {
    id: Number(i.id),
    request_id: Number(i.request_id),
    line_no: Number(i.line_no),
    party_ledger_id: Number(i.party_ledger_id),
    stock_item_id: Number(i.stock_item_id),
    item_name: i.item_name,
    unit_id: n(i.unit_id),
    unit_symbol: i.unit_symbol || null,
    requested_qty: n0(i.requested_qty),
    base_rate: n0(i.base_rate),
    regular_discount_per_unit: n0(i.regular_discount_per_unit),
    gst_percent: n0(i.gst_percent),
    discount_type: i.discount_type,
    requested_value: n0(i.requested_value),
    requested_per_unit: n0(i.requested_per_unit),
    requested_amount: n0(i.requested_amount),
    est_final_rate: n0(i.est_final_rate),
    est_taxable_value: n0(i.est_taxable_value),
    est_gst_value: n0(i.est_gst_value),
    item_status: i.item_status,
    approved_qty: approvedQty,
    approved_type: i.approved_type || null,
    approved_value: i.approved_value === null || i.approved_value === undefined ? null : n0(i.approved_value),
    approved_per_unit: i.approved_per_unit === null || i.approved_per_unit === undefined ? null : n0(i.approved_per_unit),
    approved_amount: i.approved_amount === null || i.approved_amount === undefined ? null : n0(i.approved_amount),
    approved_net_rate:
      i.approved_per_unit === null || i.approved_per_unit === undefined
        ? null
        : Math.round((n0(i.base_rate) - n0(i.regular_discount_per_unit) - n0(i.approved_per_unit)) * 100) / 100,
    decision_remarks: i.decision_remarks || null,
    reserved_qty: reserved,
    used_qty: used,
    used_amount: n0(i.used_amount),
    balance_qty: approvedQty === null ? 0 : Math.max(0, Math.round((approvedQty - used - reserved) * 1000) / 1000),
    open_key: i.open_key || null,
  };
};

const getItems = async (requestId, runner = db, { lock = false } = {}) => {
  if (lock) await runner.query(`SELECT id FROM adr_request_items WHERE request_id = ? ORDER BY id FOR UPDATE`, [requestId]);
  const [rows] = await runner.query(`${ITEM_SELECT} WHERE i.request_id = ? ORDER BY i.line_no ASC`, [requestId]);
  return rows.map(shapeItem);
};

// lines: calculated by the controller (adrCalc); only for DRAFT / CLARIFICATION requests,
// which never have utilization rows, so replacing them is safe
const replaceItems = async (conn, requestId, partyId, lines) => {
  await conn.query(`DELETE FROM adr_request_items WHERE request_id = ?`, [requestId]);
  if (!lines.length) return;
  await conn.query(
    `INSERT INTO adr_request_items
       (request_id, line_no, party_ledger_id, stock_item_id, unit_id, requested_qty, base_rate,
        regular_discount_per_unit, gst_percent, discount_type, requested_value, requested_per_unit,
        requested_amount, est_final_rate, est_taxable_value, est_gst_value, item_status)
     VALUES ?`,
    [
      lines.map((l, k) => [
        requestId,
        k + 1,
        partyId,
        l.stock_item_id,
        l.unit_id,
        l.requested_qty,
        l.base_rate,
        l.regular_discount_per_unit,
        l.gst_percent,
        l.discount_type,
        l.requested_value,
        l.requested_per_unit,
        l.requested_amount,
        l.est_final_rate,
        l.est_taxable_value,
        l.est_gst_value,
        "PENDING",
      ]),
    ],
  );
};

const resetItemDecisions = async (conn, requestId) => {
  await conn.query(
    `UPDATE adr_request_items
     SET item_status = 'PENDING', approved_qty = NULL, approved_type = NULL, approved_value = NULL,
         approved_per_unit = NULL, approved_amount = NULL, decision_remarks = NULL
     WHERE request_id = ?`,
    [requestId],
  );
};

const decideItem = async (conn, itemId, d) => {
  await conn.query(
    `UPDATE adr_request_items
     SET item_status = ?, approved_qty = ?, approved_type = ?, approved_value = ?,
         approved_per_unit = ?, approved_amount = ?, decision_remarks = ?
     WHERE id = ?`,
    [d.item_status, d.approved_qty, d.approved_type, d.approved_value, d.approved_per_unit, d.approved_amount, d.decision_remarks, itemId],
  );
};

// Duplicate guard (uq_adr_item_open). Throws ER_DUP_ENTRY when another request for the
// same party + product is in approval.
const setOpenKeys = async (conn, requestId) => {
  await conn.query(
    `UPDATE adr_request_items SET open_key = CONCAT('P', party_ledger_id, '-I', stock_item_id) WHERE request_id = ?`,
    [requestId],
  );
};
const clearOpenKeys = async (conn, requestId) => {
  await conn.query(`UPDATE adr_request_items SET open_key = NULL WHERE request_id = ?`, [requestId]);
};

// requests in approval that already hold one of these party + product pairs
const openConflicts = async (partyId, stockItemIds, excludeRequestId = 0, runner = db) => {
  if (!stockItemIds.length) return [];
  const [rows] = await runner.query(
    `SELECT r.id, r.request_no, r.status, i.stock_item_id, si.item_name
     FROM adr_request_items i
     JOIN adr_requests r ON r.id = i.request_id
     LEFT JOIN stock_items si ON si.id = i.stock_item_id
     WHERE i.party_ledger_id = ? AND i.stock_item_id IN (?) AND r.id <> ? AND r.status IN (?)`,
    [partyId, stockItemIds, excludeRequestId, IN_APPROVAL],
  );
  return rows.map((r) => ({ request_id: Number(r.id), request_no: r.request_no, status: r.status, stock_item_id: Number(r.stock_item_id), item_name: r.item_name }));
};

// approved lines with balance for the same party + products (shown to approvers as information)
const activeApprovalsFor = async (partyId, stockItemIds, excludeRequestId = 0, runner = db) => {
  if (!stockItemIds.length) return [];
  const [rows] = await runner.query(
    `SELECT r.id AS request_id, r.request_no, r.valid_till, i.stock_item_id, si.item_name, i.approved_qty,
            i.used_qty, i.reserved_qty, i.approved_per_unit
     FROM adr_request_items i
     JOIN adr_requests r ON r.id = i.request_id
     LEFT JOIN stock_items si ON si.id = i.stock_item_id
     WHERE i.party_ledger_id = ? AND i.stock_item_id IN (?) AND r.id <> ?
       AND r.status IN ('APPROVED','PARTIALLY_APPROVED') AND i.item_status IN ('APPROVED','MODIFIED')
       AND i.approved_qty > i.used_qty + i.reserved_qty`,
    [partyId, stockItemIds, excludeRequestId],
  );
  return rows.map((r) => ({
    request_id: Number(r.request_id),
    request_no: r.request_no,
    valid_till: r.valid_till,
    stock_item_id: Number(r.stock_item_id),
    item_name: r.item_name,
    balance_qty: Math.round((n0(r.approved_qty) - n0(r.used_qty) - n0(r.reserved_qty)) * 1000) / 1000,
    approved_per_unit: n0(r.approved_per_unit),
  }));
};

// ---------------------------------------------------------------- approvals
const insertApproval = async (conn, { requestId, round, stage, assignedUserId = null, status = "PENDING", actedAs = null, remarks = null }) => {
  const decided = status !== "PENDING";
  await conn.query(
    `INSERT INTO adr_approvals (request_id, round_no, stage, assigned_user_id, status, acted_as, acted_at, remarks)
     VALUES (?, ?, ?, ?, ?, ?, ${decided ? "NOW()" : "NULL"}, ?)`,
    [requestId, round, stage, assignedUserId, status, decided ? actedAs || "SYSTEM" : null, remarks],
  );
};

const pendingApproval = async (conn, requestId, round, stage) => {
  const [rows] = await conn.query(
    `SELECT * FROM adr_approvals WHERE request_id = ? AND round_no = ? AND stage = ? AND status = 'PENDING'`,
    [requestId, round, stage],
  );
  return rows[0] || null;
};

// one decision only: 0 rows changed = somebody else decided first
const decideApproval = async (conn, approvalId, { status, actedBy, actedAs, remarks }) => {
  const [r] = await conn.query(
    `UPDATE adr_approvals SET status = ?, acted_by = ?, acted_as = ?, acted_at = NOW(), remarks = ?
     WHERE id = ? AND status = 'PENDING'`,
    [status, actedBy, actedAs, remarks, approvalId],
  );
  return r.affectedRows;
};

const reassignApproval = async (conn, approvalId, userId) => {
  await conn.query(`UPDATE adr_approvals SET assigned_user_id = ? WHERE id = ? AND status = 'PENDING'`, [userId, approvalId]);
};

const cancelPendingApprovals = async (conn, requestId, actedBy, remarks) => {
  await conn.query(
    `UPDATE adr_approvals SET status = 'CANCELLED', acted_by = ?, acted_as = 'SYSTEM', acted_at = NOW(), remarks = ?
     WHERE request_id = ? AND status = 'PENDING'`,
    [actedBy, remarks, requestId],
  );
};

const listApprovals = async (requestId, runner = db) => {
  const [rows] = await runner.query(
    `SELECT a.id, a.round_no, a.stage, a.assigned_user_id, au.name AS assigned_user_name, a.status,
            a.acted_by, ab.name AS acted_by_name, a.acted_as, a.acted_at, a.remarks, a.created_at
     FROM adr_approvals a
     LEFT JOIN users au ON au.id = a.assigned_user_id
     LEFT JOIN users ab ON ab.id = a.acted_by
     WHERE a.request_id = ?
     ORDER BY a.round_no ASC, a.id ASC`,
    [requestId],
  );
  return rows.map((a) => ({
    ...a,
    id: Number(a.id),
    round_no: Number(a.round_no),
    assigned_user_id: n(a.assigned_user_id),
    acted_by: n(a.acted_by),
    assigned_user_name: a.assigned_user_name || (a.stage === "FINAL" ? "Super Admin / Admin / Final approvers" : null),
  }));
};

// ---------------------------------------------------------------- history
const addHistory = async (conn, h) => {
  const [r] = await conn.query(
    `INSERT INTO adr_history (request_id, request_item_id, round_no, event, from_status, to_status, actor_id, actor_role, remarks, data_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      h.requestId,
      h.itemId || null,
      h.round === undefined ? null : h.round,
      h.event,
      h.from || null,
      h.to || null,
      h.actorId || null,
      h.actorRole || null,
      h.remarks ? String(h.remarks).slice(0, 1000) : null,
      h.data === undefined ? null : JSON.stringify(h.data),
    ],
  );
  return r.insertId;
};

const listHistory = async (requestId, runner = db) => {
  const [rows] = await runner.query(
    `SELECT h.id, h.request_item_id, h.round_no, h.event, h.from_status, h.to_status, h.actor_id,
            u.name AS actor_name, h.actor_role, h.remarks, h.data_json, h.created_at
     FROM adr_history h
     LEFT JOIN users u ON u.id = h.actor_id
     WHERE h.request_id = ?
     ORDER BY h.id ASC`,
    [requestId],
  );
  return rows.map((h) => {
    let data = null;
    if (h.data_json !== null && h.data_json !== undefined) {
      try {
        data = typeof h.data_json === "string" ? JSON.parse(h.data_json) : h.data_json;
      } catch (_) {
        data = null;
      }
    }
    return { ...h, id: Number(h.id), request_item_id: n(h.request_item_id), round_no: n(h.round_no), actor_id: n(h.actor_id), data_json: undefined, data };
  });
};

// ---------------------------------------------------------------- attachments
const insertAttachment = async (conn, a) => {
  const [r] = await conn.query(
    `INSERT INTO adr_attachments (request_id, history_id, file_path, original_name, mime_type, size_bytes, uploaded_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [a.requestId, a.historyId || null, a.filePath, a.originalName, a.mimeType, a.sizeBytes, a.uploadedBy],
  );
  return r.insertId;
};

const listAttachments = async (requestId, runner = db) => {
  const [rows] = await runner.query(
    `SELECT a.id, a.history_id, a.file_path, a.original_name, a.mime_type, a.size_bytes, a.uploaded_by,
            u.name AS uploaded_by_name, a.uploaded_at
     FROM adr_attachments a
     LEFT JOIN users u ON u.id = a.uploaded_by
     WHERE a.request_id = ? AND a.is_deleted = 0
     ORDER BY a.id ASC`,
    [requestId],
  );
  return rows.map((a) => ({ ...a, id: Number(a.id), history_id: n(a.history_id), uploaded_by: Number(a.uploaded_by), size_bytes: n(a.size_bytes) }));
};

const countAttachments = async (requestId, runner = db) => {
  const [[r]] = await runner.query(`SELECT COUNT(*) AS c FROM adr_attachments WHERE request_id = ? AND is_deleted = 0`, [requestId]);
  return Number(r.c) || 0;
};

const getAttachment = async (id, runner = db) => {
  const [rows] = await runner.query(`SELECT * FROM adr_attachments WHERE id = ? AND is_deleted = 0`, [id]);
  return rows[0] || null;
};

const softDeleteAttachment = async (conn, id, userId) => {
  const [r] = await conn.query(`UPDATE adr_attachments SET is_deleted = 1, deleted_by = ?, deleted_at = NOW() WHERE id = ? AND is_deleted = 0`, [userId, id]);
  return r.affectedRows;
};

// ---------------------------------------------------------------- lists
const SORTS = {
  created_at: "r.created_at",
  request_no: "r.id",
  party: "l.ledger_name",
  requested_by: "ru.name",
  status: "r.status",
  requested_discount_value: "r.requested_discount_value",
  approved_discount_value: "r.approved_discount_value",
  valid_till: "r.valid_till",
  submitted_at: "r.submitted_at",
};

// filters: { where: [sql], params: [], search, status, statuses, date_from, date_to,
//            party_ledger_id, requested_by, stock_item_id, sort, dir, page, limit }
const listRequests = async (f, runner = db) => {
  const where = [...(f.where || ["1=1"])];
  const params = [...(f.params || [])];
  if (f.search) {
    where.push("(r.request_no LIKE ? OR l.ledger_name LIKE ? OR ru.name LIKE ?)");
    params.push(`%${f.search}%`, `%${f.search}%`, `%${f.search}%`);
  }
  if (f.statuses && f.statuses.length) {
    where.push("r.status IN (?)");
    params.push(f.statuses);
  }
  if (f.date_from) {
    where.push("DATE(r.created_at) >= ?");
    params.push(f.date_from);
  }
  if (f.date_to) {
    where.push("DATE(r.created_at) <= ?");
    params.push(f.date_to);
  }
  if (f.party_ledger_id) {
    where.push("r.party_ledger_id = ?");
    params.push(f.party_ledger_id);
  }
  if (f.requested_by) {
    where.push("r.requested_by = ?");
    params.push(f.requested_by);
  }
  if (f.stock_item_id) {
    where.push("EXISTS (SELECT 1 FROM adr_request_items fi WHERE fi.request_id = r.id AND fi.stock_item_id = ?)");
    params.push(f.stock_item_id);
  }
  const whereSql = where.join(" AND ");
  const from = `FROM adr_requests r
    LEFT JOIN ledgers l ON l.id = r.party_ledger_id
    LEFT JOIN users ru ON ru.id = r.requested_by
    LEFT JOIN users rsm ON rsm.id = r.rsm_user_id`;
  const [[c]] = await runner.query(`SELECT COUNT(*) AS total ${from} WHERE ${whereSql}`, params);
  const sort = SORTS[f.sort] || "r.created_at";
  const dir = String(f.dir || "desc").toLowerCase() === "asc" ? "ASC" : "DESC";
  const limit = f.limit || 20;
  const page = f.page || 1;
  const [rows] = await runner.query(
    `SELECT r.id, r.request_no, r.status, r.current_stage, r.round_no, r.requested_by, ru.name AS requested_by_name,
            r.party_ledger_id, l.ledger_name AS party_name, l.state AS party_state, r.rsm_user_id, rsm.name AS rsm_name,
            r.rsm_skipped, r.reason_text, r.total_qty, r.gross_value, r.requested_discount_value,
            r.approved_discount_value, r.utilized_discount_value, r.valid_from, r.valid_till,
            r.submitted_at, r.final_decided_at, r.created_at, r.updated_at, r.version,
            (SELECT COUNT(*) FROM adr_request_items ci WHERE ci.request_id = r.id) AS item_count
     ${from}
     WHERE ${whereSql}
     ORDER BY ${sort} ${dir}, r.id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, (page - 1) * limit],
  );
  const total = Number(c.total) || 0;
  return {
    rows: rows.map((r) => ({
      ...shapeRequest(r),
      item_count: Number(r.item_count) || 0,
    })),
    pagination: { page, limit, total, total_pages: Math.max(1, Math.ceil(total / limit)) },
  };
};

module.exports = {
  productsByIds,
  searchProducts,
  searchParties,
  getRequest,
  insertRequest,
  updateRequest,
  getItems,
  replaceItems,
  resetItemDecisions,
  decideItem,
  setOpenKeys,
  clearOpenKeys,
  openConflicts,
  activeApprovalsFor,
  insertApproval,
  pendingApproval,
  decideApproval,
  reassignApproval,
  cancelPendingApprovals,
  listApprovals,
  addHistory,
  listHistory,
  insertAttachment,
  listAttachments,
  countAttachments,
  getAttachment,
  softDeleteAttachment,
  listRequests,
  shapeRequest,
  shapeItem,
};

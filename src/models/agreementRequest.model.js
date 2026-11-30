// NEW — Distributor Agreement requests (tables from migration 04_crm9_schema.sql):
//   distributor_agreement_requests          one row per request
//   distributor_agreement_request_history   every action (submitted / approved / rejected / letter)
// A distributor can have at most ONE active request (PENDING or APPROVED); a rejected
// request can be followed by a new one (resubmission). The unique generated column
// active_distributor_id enforces this in the database as well.
const db = require("../config/db");

const STATUSES = ["PENDING", "APPROVED", "REJECTED"];

const getDistributor = async (conn, distributorId) => {
  const [[row]] = await conn.query(
    `SELECT id, firm_name, customer_name, contact_number, gst_number, firm_type,
            district, state, created_by, created_by_name
     FROM distributors WHERE id = ?`,
    [distributorId],
  );
  return row || null;
};

const findActiveRequest = async (conn, distributorId, { forUpdate = false } = {}) => {
  const [[row]] = await conn.query(
    `SELECT * FROM distributor_agreement_requests
     WHERE distributor_id = ? AND status IN ('PENDING', 'APPROVED')
     ORDER BY id DESC LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`,
    [distributorId],
  );
  return row || null;
};

const getLatestRequest = async (conn, distributorId) => {
  const [[row]] = await conn.query(
    `SELECT r.*, rb.name AS requested_by_name, db2.name AS decided_by_name
     FROM distributor_agreement_requests r
     LEFT JOIN users rb ON rb.id = r.requested_by
     LEFT JOIN users db2 ON db2.id = r.decided_by
     WHERE r.distributor_id = ?
     ORDER BY r.id DESC LIMIT 1`,
    [distributorId],
  );
  return row || null;
};

const isAgreementApproved = async (conn, distributorId) => {
  const [[row]] = await conn.query(
    `SELECT id FROM distributor_agreement_requests
     WHERE distributor_id = ? AND status = 'APPROVED'
     ORDER BY id DESC LIMIT 1`,
    [distributorId],
  );
  return row ? Number(row.id) : null;
};

const insertRequest = async (conn, { distributorId, requestedBy, remarks }) => {
  const [r] = await conn.query(
    `INSERT INTO distributor_agreement_requests (distributor_id, requested_by, status, request_remarks)
     VALUES (?, ?, 'PENDING', ?)`,
    [distributorId, requestedBy, remarks || null],
  );
  return r.insertId;
};

const addHistory = async (conn, { requestId, distributorId, action, actionBy, remarks }) => {
  await conn.query(
    `INSERT INTO distributor_agreement_request_history (request_id, distributor_id, action, action_by, remarks)
     VALUES (?, ?, ?, ?, ?)`,
    [requestId, distributorId, action, actionBy, remarks || null],
  );
};

const getRequestForUpdate = async (conn, id) => {
  const [[row]] = await conn.query(
    `SELECT * FROM distributor_agreement_requests WHERE id = ? FOR UPDATE`,
    [id],
  );
  return row || null;
};

const decide = async (conn, id, { status, decidedBy, remarks }) => {
  await conn.query(
    `UPDATE distributor_agreement_requests
     SET status = ?, decided_by = ?, decided_at = NOW(), decision_remarks = ?
     WHERE id = ? AND status = 'PENDING'`,
    [status, decidedBy, remarks || null, id],
  );
};

const markLetterGenerated = async (conn, distributorId, { userId, filePath }) => {
  const requestId = await isAgreementApproved(conn, distributorId);
  if (!requestId) return null;
  await conn.query(
    `UPDATE distributor_agreement_requests
     SET agreement_generated_at = NOW(), agreement_generated_by = ?, agreement_file_path = ?
     WHERE id = ?`,
    [userId || null, filePath || null, requestId],
  );
  await addHistory(conn, {
    requestId,
    distributorId,
    action: "LETTER_GENERATED",
    actionBy: userId || null,
    remarks: null,
  });
  return requestId;
};

const getHistory = async (conn, { requestId = null, distributorId = null }) => {
  const where = requestId ? "h.request_id = ?" : "h.distributor_id = ?";
  const [rows] = await conn.query(
    `SELECT h.id, h.request_id, h.action, h.remarks, h.created_at, h.action_by, u.name AS action_by_name
     FROM distributor_agreement_request_history h
     LEFT JOIN users u ON u.id = h.action_by
     WHERE ${where}
     ORDER BY h.id ASC`,
    [requestId || distributorId],
  );
  return rows;
};

const SELECT_LIST = `
  SELECT r.id, r.distributor_id, r.status, r.request_remarks, r.decision_remarks,
         r.requested_by, rb.name AS requested_by_name, r.created_at,
         r.decided_by, dcb.name AS decided_by_name, r.decided_at,
         r.agreement_generated_at, r.agreement_generated_by,
         d.firm_name, d.customer_name, d.contact_number, d.gst_number, d.firm_type,
         d.district, d.state, d.created_by AS distributor_created_by, d.created_by_name AS onboarded_by_name
  FROM distributor_agreement_requests r
  JOIN distributors d ON d.id = r.distributor_id
  LEFT JOIN users rb ON rb.id = r.requested_by
  LEFT JOIN users dcb ON dcb.id = r.decided_by`;

const listRequests = async ({ status, search, page = 1, limit = 20, approvedOnly = false }) => {
  const where = [];
  const params = [];
  if (approvedOnly) {
    where.push("r.status = 'APPROVED'");
  } else if (status && STATUSES.includes(status)) {
    where.push("r.status = ?");
    params.push(status);
  }
  if (search) {
    const s = `%${search}%`;
    where.push("(d.firm_name LIKE ? OR d.customer_name LIKE ? OR d.contact_number LIKE ? OR d.gst_number LIKE ? OR rb.name LIKE ?)");
    params.push(s, s, s, s, s);
  }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const lim = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const off = (Math.max(Number(page) || 1, 1) - 1) * lim;
  const [rows] = await db.query(
    `${SELECT_LIST} ${w} ORDER BY ${approvedOnly ? "r.decided_at DESC," : ""} r.id DESC LIMIT ? OFFSET ?`,
    [...params, lim, off],
  );
  const [[{ total }]] = await db.query(
    `SELECT COUNT(*) AS total
     FROM distributor_agreement_requests r
     JOIN distributors d ON d.id = r.distributor_id
     LEFT JOIN users rb ON rb.id = r.requested_by
     ${w}`,
    params,
  );
  const [countRows] = await db.query(
    `SELECT status, COUNT(*) AS c FROM distributor_agreement_requests GROUP BY status`,
  );
  const counts = { PENDING: 0, APPROVED: 0, REJECTED: 0 };
  for (const c of countRows) if (counts[c.status] !== undefined) counts[c.status] = Number(c.c) || 0;
  return { rows, total: Number(total) || 0, counts, page: Math.max(Number(page) || 1, 1), limit: lim };
};

const getRequestById = async (id) => {
  const [[row]] = await db.query(`${SELECT_LIST} WHERE r.id = ?`, [id]);
  return row || null;
};

/** distributors onboarded by the user, with the latest agreement request (APK list) */
const listMyDistributors = async (userId, { page = 1, limit = 30 } = {}) => {
  const lim = Math.min(Math.max(Number(limit) || 30, 1), 100);
  const off = (Math.max(Number(page) || 1, 1) - 1) * lim;
  const [rows] = await db.query(
    `SELECT d.id AS distributor_id, d.firm_name, d.customer_name, d.contact_number, d.gst_number, d.firm_type,
            r.id AS request_id, r.status, r.created_at AS requested_at, r.decided_at, r.decision_remarks
     FROM distributors d
     LEFT JOIN distributor_agreement_requests r ON r.id = (
       SELECT MAX(r2.id) FROM distributor_agreement_requests r2 WHERE r2.distributor_id = d.id
     )
     WHERE d.created_by = ?
     ORDER BY d.id DESC
     LIMIT ? OFFSET ?`,
    [userId, lim, off],
  );
  const [[{ total }]] = await db.query(`SELECT COUNT(*) AS total FROM distributors WHERE created_by = ?`, [userId]);
  return { rows, total: Number(total) || 0 };
};

/** latest request status per distributor id (React distributor list) */
const latestStatusByDistributor = async (distributorIds) => {
  const ids = [...new Set((distributorIds || []).map(Number).filter((x) => Number.isInteger(x) && x > 0))];
  if (!ids.length) return {};
  const [rows] = await db.query(
    `SELECT r.distributor_id, r.id, r.status
     FROM distributor_agreement_requests r
     WHERE r.id IN (SELECT MAX(r2.id) FROM distributor_agreement_requests r2 WHERE r2.distributor_id IN (?) GROUP BY r2.distributor_id)`,
    [ids],
  );
  const out = {};
  for (const r of rows) out[r.distributor_id] = { request_id: r.id, status: r.status };
  return out;
};

// Admin / Super Admin, or APPROVE_DISTRIBUTOR_AGREEMENT (same rule as leave approvers)
const getApproverIds = async (conn, exceptUserId) => {
  const [rows] = await conn.query(
    `SELECT DISTINCT u.id
     FROM users u
     LEFT JOIN roles r ON r.id = u.role_id
     WHERE u.is_active = 1 AND u.id <> ?
       AND (r.name IN ('ADMIN', 'SUPER_ADMIN')
            OR EXISTS (SELECT 1 FROM user_permissions up
                       JOIN permissions p ON p.id = up.permission_id
                       WHERE up.user_id = u.id AND up.is_allowed = 1 AND p.code = 'APPROVE_DISTRIBUTOR_AGREEMENT'))`,
    [exceptUserId],
  );
  return rows.map((r) => Number(r.id));
};

const clearSubmittedNotifications = async (conn, requestId) => {
  await conn.query(
    `UPDATE beat_notifications SET is_read = 1, read_at = NOW()
     WHERE ref_id = ? AND plan_id IS NULL AND type = 'AGR_SUBMITTED' AND is_read = 0`,
    [requestId],
  );
};

module.exports = {
  STATUSES,
  getDistributor,
  findActiveRequest,
  getLatestRequest,
  isAgreementApproved,
  insertRequest,
  addHistory,
  getRequestForUpdate,
  decide,
  markLetterGenerated,
  getHistory,
  listRequests,
  getRequestById,
  listMyDistributors,
  latestStatusByDistributor,
  getApproverIds,
  clearSubmittedNotifications,
};

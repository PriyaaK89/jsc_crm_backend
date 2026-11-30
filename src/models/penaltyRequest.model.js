// NEW (crm11) — Penalty Requests on the existing emp_penalty table.
// Only rows with a request_no belong to this workflow (older React "Employee Penalty"
// rows are left exactly as they are). Evidence and history are in their own tables
// (sql/07_crm11_penalty_requests.sql).
const db = require("../config/db");
const { STATUS, OPEN_STATUSES, REVIEW_PERMISSION } = require("../services/penaltyRules");

const ADMIN_ROLES = ["ADMIN", "SUPER_ADMIN"];

/** active user with designation (job_roles) and department; contact only when asked */
const getUser = async (userId, { withContact = false } = {}, runner = db) => {
  const [[row]] = await runner.query(
    `SELECT u.id, u.name, u.is_active, u.department_id, r.name AS role,
            jr.name AS designation, d.name AS department${withContact ? ", u.contact_no" : ""}
     FROM users u
     LEFT JOIN roles r ON r.id = u.role_id
     LEFT JOIN job_roles jr ON jr.id = u.job_role_id
     LEFT JOIN department d ON d.id = u.department_id
     WHERE u.id = ?`,
    [userId],
  );
  return row || null;
};

/** employees a request can be raised against (active, not the raiser) — no phone numbers */
const listEmployees = async ({ search = "", exceptUserId }, runner = db) => {
  const params = [exceptUserId];
  let where = "u.is_active = 1 AND u.id <> ?";
  if (search) {
    where += " AND (u.name LIKE ? OR jr.name LIKE ? OR d.name LIKE ?)";
    const s = `%${search}%`;
    params.push(s, s, s);
  }
  const [rows] = await runner.query(
    `SELECT u.id, u.name, jr.name AS designation, d.name AS department
     FROM users u
     LEFT JOIN job_roles jr ON jr.id = u.job_role_id
     LEFT JOIN department d ON d.id = u.department_id
     WHERE ${where}
     ORDER BY u.name ASC
     LIMIT 500`,
    params,
  );
  return rows;
};

// emp_penalty.reason is an existing column: its length is read once from the database so a
// long rule text is shortened to fit instead of failing on strict MySQL
let reasonLength = null;
const getReasonLength = async (runner) => {
  if (reasonLength) return reasonLength;
  try {
    const [[row]] = await runner.query(
      `SELECT CHARACTER_MAXIMUM_LENGTH AS len FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'emp_penalty' AND COLUMN_NAME = 'reason'`,
    );
    const n = Number(row && row.len);
    reasonLength = Number.isFinite(n) && n > 0 ? Math.min(n, 255) : 255;
  } catch (_) {
    reasonLength = 255;
  }
  return reasonLength;
};

const insertRequest = async (conn, f) => {
  const reasonMax = await getReasonLength(conn);
  const [r] = await conn.query(
    `INSERT INTO emp_penalty
       (employee_id, reason, amount, imposed_by,
        incident_date, rule_violated, incident_location, proposed_action, incident_details,
        declaration_confirmed, request_status, requested_at, response_due_date, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NOW(), DATE_ADD(CURDATE(), INTERVAL ? DAY), NOW())`,
    [
      f.employeeId, String(f.rule).slice(0, reasonMax), f.amount, f.raisedBy,
      f.incidentDate, f.rule, f.location, f.action, f.details,
      STATUS.PENDING_RESPONSE, f.responseDays,
    ],
  );
  return r.insertId;
};

const setRequestNo = async (conn, id, no) => {
  await conn.query(`UPDATE emp_penalty SET request_no = ? WHERE id = ?`, [no, id]);
};

const insertEvidence = async (conn, penaltyId, files, userId) => {
  if (!files.length) return;
  await conn.query(
    `INSERT INTO emp_penalty_evidence (penalty_id, file_path, original_name, mime_type, size_bytes, uploaded_by)
     VALUES ?`,
    [files.map((f) => [penaltyId, f.filePath, f.originalName, f.mimeType, f.sizeBytes, userId])],
  );
};

const addHistory = async (conn, { penaltyId, action, actionBy, fromStatus = null, toStatus = null, remarks = null }) => {
  await conn.query(
    `INSERT INTO emp_penalty_history (penalty_id, action, action_by, from_status, to_status, remarks)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [penaltyId, action, actionBy || null, fromStatus, toStatus, remarks ? String(remarks).slice(0, 2000) : null],
  );
};

const SELECT_REQUEST = `
  SELECT p.id, p.request_no, p.employee_id, p.imposed_by, p.incident_date, p.rule_violated,
         p.incident_location, p.proposed_action, p.amount AS proposed_amount, p.incident_details,
         p.request_status, p.requested_at, p.response_due_date, p.employee_response,
         p.employee_responded_at, p.reviewer_id, p.reviewer_assigned_at, p.decision,
         p.final_action, p.final_amount, p.decision_remarks, p.decided_by, p.decided_at,
         p.withdrawn_at, p.withdraw_reason,
         e.name AS employee_name, ejr.name AS employee_designation,
         rb.name AS raised_by_name, rv.name AS reviewer_name, dc.name AS decided_by_name
  FROM emp_penalty p
  JOIN users e ON e.id = p.employee_id
  LEFT JOIN job_roles ejr ON ejr.id = e.job_role_id
  LEFT JOIN users rb ON rb.id = p.imposed_by
  LEFT JOIN users rv ON rv.id = p.reviewer_id
  LEFT JOIN users dc ON dc.id = p.decided_by`;

const getRequest = async (id, { lock = false } = {}, runner = db) => {
  const [[row]] = await runner.query(
    lock
      ? `SELECT * FROM emp_penalty WHERE id = ? AND request_no IS NOT NULL FOR UPDATE`
      : `${SELECT_REQUEST} WHERE p.id = ? AND p.request_no IS NOT NULL`,
    [id],
  );
  return row || null;
};

/**
 * scope: involved (default: against me, raised by me or assigned to me) | mine | raised |
 *        review | all (admins only — the controller checks)
 */
const listRequests = async ({ scope = "involved", userId, search = "", status = "", page = 1, limit = 20 }, runner = db) => {
  const where = ["p.request_no IS NOT NULL"];
  const params = [];
  if (scope === "mine") {
    where.push("p.employee_id = ?");
    params.push(userId);
  } else if (scope === "raised") {
    where.push("p.imposed_by = ?");
    params.push(userId);
  } else if (scope === "review") {
    where.push("p.reviewer_id = ?");
    params.push(userId);
  } else if (scope !== "all") {
    where.push("(p.employee_id = ? OR p.imposed_by = ? OR p.reviewer_id = ?)");
    params.push(userId, userId, userId);
  }
  if (status) {
    where.push("p.request_status = ?");
    params.push(status);
  }
  if (search) {
    const s = `%${search}%`;
    where.push(`(e.name LIKE ? OR p.rule_violated LIKE ? OR p.request_no LIKE ? OR p.incident_location LIKE ?
                 OR p.request_status LIKE ? OR rb.name LIKE ?)`);
    params.push(s, s, s, s, `%${search.replace(/\s+/g, "_")}%`, s);
  }
  const lim = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const pg = Math.max(Number(page) || 1, 1);
  const w = `WHERE ${where.join(" AND ")}`;
  const [rows] = await runner.query(
    `${SELECT_REQUEST} ${w} ORDER BY p.requested_at DESC, p.id DESC LIMIT ? OFFSET ?`,
    [...params, lim, (pg - 1) * lim],
  );
  const [[{ total }]] = await runner.query(
    `SELECT COUNT(*) AS total FROM emp_penalty p
     JOIN users e ON e.id = p.employee_id
     LEFT JOIN users rb ON rb.id = p.imposed_by
     ${w}`,
    params,
  );
  return { rows, total: Number(total) || 0, page: pg, limit: lim };
};

const listEvidence = async (penaltyId, runner = db) => {
  const [rows] = await runner.query(
    `SELECT ev.id, ev.file_path, ev.original_name, ev.mime_type, ev.size_bytes, ev.uploaded_at,
            ev.uploaded_by, u.name AS uploaded_by_name
     FROM emp_penalty_evidence ev
     LEFT JOIN users u ON u.id = ev.uploaded_by
     WHERE ev.penalty_id = ?
     ORDER BY ev.id ASC`,
    [penaltyId],
  );
  return rows;
};

const getEvidence = async (penaltyId, evidenceId, runner = db) => {
  const [[row]] = await runner.query(
    `SELECT id, file_path, original_name, mime_type FROM emp_penalty_evidence WHERE id = ? AND penalty_id = ?`,
    [evidenceId, penaltyId],
  );
  return row || null;
};

const getHistory = async (penaltyId, runner = db) => {
  const [rows] = await runner.query(
    `SELECT h.id, h.action, h.from_status, h.to_status, h.remarks, h.created_at, h.action_by,
            u.name AS action_by_name
     FROM emp_penalty_history h
     LEFT JOIN users u ON u.id = h.action_by
     WHERE h.penalty_id = ?
     ORDER BY h.id ASC`,
    [penaltyId],
  );
  return rows;
};

/** explicit holders of PENALTY_REVIEW (independent authority), with their open workload */
const reviewerPool = async (excludeIds, runner = db) => {
  const ex = [...new Set(excludeIds.map(Number).filter(Boolean))];
  const [rows] = await runner.query(
    `SELECT u.id, u.name, jr.name AS designation,
            (SELECT COUNT(*) FROM emp_penalty op
             WHERE op.reviewer_id = u.id AND op.request_status IN (?)) AS open_reviews
     FROM users u
     LEFT JOIN job_roles jr ON jr.id = u.job_role_id
     WHERE u.is_active = 1
       AND u.id NOT IN (?)
       AND EXISTS (SELECT 1 FROM user_permissions up JOIN permissions pm ON pm.id = up.permission_id
                   WHERE up.user_id = u.id AND up.is_allowed = 1 AND pm.code = ?)
     ORDER BY open_reviews ASC, u.id ASC`,
    [OPEN_STATUSES, ex.length ? ex : [0], REVIEW_PERMISSION],
  );
  return rows.map((r) => ({ ...r, open_reviews: Number(r.open_reviews) || 0 }));
};

/** who an admin may assign: permission holders + Admin / Super Admin (all independent) */
const assignableReviewers = async (excludeIds, runner = db) => {
  const ex = [...new Set(excludeIds.map(Number).filter(Boolean))];
  const [rows] = await runner.query(
    `SELECT u.id, u.name, jr.name AS designation, r.name AS role
     FROM users u
     LEFT JOIN roles r ON r.id = u.role_id
     LEFT JOIN job_roles jr ON jr.id = u.job_role_id
     WHERE u.is_active = 1
       AND u.id NOT IN (?)
       AND (r.name IN (?)
            OR EXISTS (SELECT 1 FROM user_permissions up JOIN permissions pm ON pm.id = up.permission_id
                       WHERE up.user_id = u.id AND up.is_allowed = 1 AND pm.code = ?))
     ORDER BY u.name ASC`,
    [ex.length ? ex : [0], ADMIN_ROLES, REVIEW_PERMISSION],
  );
  return rows;
};

const getAdminIds = async (excludeIds, runner = db) => {
  const ex = [...new Set(excludeIds.map(Number).filter(Boolean))];
  const [rows] = await runner.query(
    `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
     WHERE u.is_active = 1 AND r.name IN (?) AND u.id NOT IN (?)`,
    [ADMIN_ROLES, ex.length ? ex : [0]],
  );
  return rows.map((r) => Number(r.id));
};

const setReviewer = async (conn, id, reviewerId, assignedBy) => {
  await conn.query(
    `UPDATE emp_penalty SET reviewer_id = ?, reviewer_assigned_at = NOW(), reviewer_assigned_by = ?, updated_at = NOW()
     WHERE id = ?`,
    [reviewerId, assignedBy || null, id],
  );
};

const saveResponse = async (conn, id, text) => {
  await conn.query(
    `UPDATE emp_penalty SET employee_response = ?, employee_responded_at = NOW(), request_status = ?, updated_at = NOW()
     WHERE id = ? AND request_status = ?`,
    [text, STATUS.PENDING_REVIEW, id, STATUS.PENDING_RESPONSE],
  );
};

const saveDecision = async (conn, id, { status, finalAction, finalAmount, remarks, decidedBy }) => {
  await conn.query(
    `UPDATE emp_penalty
     SET request_status = ?, decision = ?, final_action = ?, final_amount = ?, decision_remarks = ?,
         decided_by = ?, decided_at = NOW(), updated_at = NOW()
     WHERE id = ? AND request_status IN (?)`,
    [status, status, finalAction, finalAmount, remarks, decidedBy, id, OPEN_STATUSES],
  );
};

const saveWithdraw = async (conn, id, { reason }) => {
  await conn.query(
    `UPDATE emp_penalty SET request_status = ?, withdrawn_at = NOW(), withdraw_reason = ?, updated_at = NOW()
     WHERE id = ? AND request_status IN (?)`,
    [STATUS.WITHDRAWN, reason, id, OPEN_STATUSES],
  );
};

/** open "please act" bell items for this request are done */
const clearNotifications = async (conn, penaltyId, types, userIds = null) => {
  const params = [penaltyId, types];
  let extra = "";
  if (userIds && userIds.length) {
    extra = " AND user_id IN (?)";
    params.push(userIds);
  }
  await conn.query(
    `UPDATE beat_notifications SET is_read = 1, read_at = NOW()
     WHERE ref_id = ? AND plan_id IS NULL AND type IN (?) AND is_read = 0${extra}`,
    params,
  );
};

module.exports = {
  getUser,
  listEmployees,
  insertRequest,
  setRequestNo,
  insertEvidence,
  addHistory,
  getRequest,
  listRequests,
  listEvidence,
  getEvidence,
  getHistory,
  reviewerPool,
  assignableReviewers,
  getAdminIds,
  setReviewer,
  saveResponse,
  saveDecision,
  saveWithdraw,
  clearNotifications,
};

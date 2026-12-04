// Leave requests: leave_requests (one row per request) + leave_request_days (one row per date).
// Attendance itself stays in emp_attendance; approval writes / converts 'leave' rows there.
// Functions that take `conn` run inside the caller's transaction.
const db = require("../config/db");

const ACTIVE_STATUSES = ["PENDING", "APPROVED"];

// serialises every leave change of one employee (create / approve / reject / cancel)
const lockEmployee = async (conn, employeeId) => {
  const [[row]] = await conn.query(`SELECT id, name, is_active FROM users WHERE id = ? FOR UPDATE`, [employeeId]);
  return row || null;
};

// dates of this employee already covered by a pending or approved request
const findActiveDays = async (conn, employeeId, from, to) => {
  const [rows] = await conn.query(
    `SELECT DATE_FORMAT(d.leave_date, '%Y-%m-%d') AS leave_date, r.id AS request_id, r.status
     FROM leave_request_days d
     JOIN leave_requests r ON r.id = d.leave_request_id
     WHERE d.employee_id = ? AND d.leave_date BETWEEN ? AND ?
       AND r.status IN (?) AND d.day_status IN ('PENDING', 'APPROVED')
     ORDER BY d.leave_date`,
    [employeeId, from, to, ACTIVE_STATUSES],
  );
  return rows;
};

const getAttendanceInRange = async (conn, employeeId, from, to, { forUpdate = false } = {}) => {
  const [rows] = await conn.query(
    `SELECT id, DATE_FORMAT(attendance_date, '%Y-%m-%d') AS d, status, attendance_unit
     FROM emp_attendance
     WHERE employee_id = ? AND attendance_date BETWEEN ? AND ?${forUpdate ? " FOR UPDATE" : ""}`,
    [employeeId, from, to],
  );
  return rows;
};

const getHolidaysInRange = async (conn, from, to) => {
  const [rows] = await conn.query(
    `SELECT DATE_FORMAT(holiday_date, '%Y-%m-%d') AS d, holiday_name
     FROM company_holidays WHERE holiday_date BETWEEN ? AND ?`,
    [from, to],
  );
  return rows;
};

const insertRequest = async (conn, { employeeId, from, to, totalDays, reason }) => {
  const [res] = await conn.query(
    `INSERT INTO leave_requests (employee_id, from_date, to_date, total_days, reason, status)
     VALUES (?, ?, ?, ?, ?, 'PENDING')`,
    [employeeId, from, to, totalDays, reason],
  );
  return res.insertId;
};

// days: [{ date, status: 'PENDING' | 'SKIPPED', skipReason }]
const insertDays = async (conn, requestId, employeeId, days) => {
  if (!days.length) return;
  await conn.query(
    `INSERT INTO leave_request_days (leave_request_id, employee_id, leave_date, day_status, skip_reason)
     VALUES ?`,
    [days.map((d) => [requestId, employeeId, d.date, d.status, d.skipReason || null])],
  );
};

const getRequestForUpdate = async (conn, id) => {
  const [[row]] = await conn.query(
    `SELECT id, employee_id, DATE_FORMAT(from_date, '%Y-%m-%d') AS from_date,
            DATE_FORMAT(to_date, '%Y-%m-%d') AS to_date, total_days, reason, status
     FROM leave_requests WHERE id = ? FOR UPDATE`,
    [id],
  );
  return row || null;
};

const getDaysForUpdate = async (conn, requestId) => {
  const [rows] = await conn.query(
    `SELECT id, DATE_FORMAT(leave_date, '%Y-%m-%d') AS leave_date, day_status
     FROM leave_request_days WHERE leave_request_id = ? ORDER BY leave_date FOR UPDATE`,
    [requestId],
  );
  return rows;
};

const updateDay = async (conn, dayId, fields) => {
  const cols = Object.keys(fields);
  if (!cols.length) return;
  await conn.query(
    `UPDATE leave_request_days SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`,
    [...cols.map((c) => fields[c]), dayId],
  );
};

const setDaysStatus = async (conn, requestId, fromStatus, toStatus) => {
  await conn.query(
    `UPDATE leave_request_days SET day_status = ? WHERE leave_request_id = ? AND day_status = ?`,
    [toStatus, requestId, fromStatus],
  );
};

const decideRequest = async (conn, id, { status, decidedBy, remarks }) => {
  await conn.query(
    `UPDATE leave_requests
     SET status = ?, decided_by = ?, decided_at = NOW(), decision_remarks = ?
     WHERE id = ? AND status = 'PENDING'`,
    [status, decidedBy, remarks, id],
  );
};

const cancelRequest = async (conn, id) => {
  await conn.query(
    `UPDATE leave_requests SET status = 'CANCELLED', cancelled_at = NOW()
     WHERE id = ? AND status = 'PENDING'`,
    [id],
  );
};

// attendance written by an approved day
const insertLeaveAttendance = async (conn, employeeId, date, reason) => {
  const [res] = await conn.query(
    `INSERT INTO emp_attendance (employee_id, attendance_date, status, attendance_unit, leave_reason, created_at, updated_at)
     VALUES (?, ?, 'leave', 'leave', ?, NOW(), NOW())`,
    [employeeId, date, reason],
  );
  return res.insertId;
};

const convertAbsentToLeave = async (conn, attendanceId, reason) => {
  const [res] = await conn.query(
    `UPDATE emp_attendance SET status = 'leave', attendance_unit = 'leave', leave_reason = ?, updated_at = NOW()
     WHERE id = ? AND status = 'absent'`,
    [reason, attendanceId],
  );
  return res.affectedRows || 0;
};

// ---------------------------------------------------------------- reads ----
const SELECT_REQUEST = `
  SELECT r.id, r.employee_id, u.name AS employee_name, u.contact_no AS employee_contact,
         jr.name AS job_role, dep.name AS department,
         DATE_FORMAT(r.from_date, '%Y-%m-%d') AS from_date, DATE_FORMAT(r.to_date, '%Y-%m-%d') AS to_date,
         r.total_days, r.reason, r.status,
         r.decided_by, db_.name AS decided_by_name,
         DATE_FORMAT(r.decided_at, '%Y-%m-%d %H:%i:%s') AS decided_at, r.decision_remarks,
         DATE_FORMAT(r.cancelled_at, '%Y-%m-%d %H:%i:%s') AS cancelled_at,
         DATE_FORMAT(r.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
         DATE_FORMAT(r.updated_at, '%Y-%m-%d %H:%i:%s') AS updated_at
  FROM leave_requests r
  LEFT JOIN users u ON u.id = r.employee_id
  LEFT JOIN job_roles jr ON jr.id = u.job_role_id
  LEFT JOIN department dep ON dep.id = u.department_id
  LEFT JOIN users db_ ON db_.id = r.decided_by`;

const getDaysOf = async (requestIds) => {
  const map = new Map();
  if (!requestIds.length) return map;
  const [rows] = await db.query(
    `SELECT leave_request_id, DATE_FORMAT(leave_date, '%Y-%m-%d') AS leave_date, day_status,
            skip_reason, attendance_id, attendance_action
     FROM leave_request_days WHERE leave_request_id IN (?) ORDER BY leave_date`,
    [requestIds],
  );
  for (const r of rows) {
    if (!map.has(r.leave_request_id)) map.set(r.leave_request_id, []);
    map.get(r.leave_request_id).push({
      leave_date: r.leave_date,
      day_status: r.day_status,
      skip_reason: r.skip_reason,
      attendance_id: r.attendance_id,
      attendance_action: r.attendance_action,
    });
  }
  return map;
};

const withDays = async (rows) => {
  const days = await getDaysOf(rows.map((r) => r.id));
  return rows.map((r) => ({ ...r, days: days.get(r.id) || [] }));
};

const getById = async (id) => {
  const [rows] = await db.query(`${SELECT_REQUEST} WHERE r.id = ?`, [id]);
  if (!rows[0]) return null;
  return (await withDays(rows))[0];
};

// filters: { employeeId, status, from, to, search, page, limit }
const list = async ({ employeeId, status, from, to, search, page = 1, limit = 20 } = {}) => {
  const where = [];
  const params = [];
  if (employeeId) {
    where.push("r.employee_id = ?");
    params.push(employeeId);
  }
  if (status && ["PENDING", "APPROVED", "REJECTED", "CANCELLED"].includes(status)) {
    where.push("r.status = ?");
    params.push(status);
  }
  if (from) {
    where.push("r.to_date >= ?");
    params.push(from);
  }
  if (to) {
    where.push("r.from_date <= ?");
    params.push(to);
  }
  if (search) {
    where.push("(u.name LIKE ? OR u.contact_no LIKE ? OR r.reason LIKE ?)");
    const s = `%${search}%`;
    params.push(s, s, s);
  }
  const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";
  const lim = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const pg = Math.max(Number(page) || 1, 1);

  const [[cnt]] = await db.query(
    `SELECT COUNT(*) AS total FROM leave_requests r LEFT JOIN users u ON u.id = r.employee_id${whereSql}`,
    params,
  );
  const [rows] = await db.query(
    `${SELECT_REQUEST}${whereSql} ORDER BY (r.status = 'PENDING') DESC, r.id DESC LIMIT ? OFFSET ?`,
    [...params, lim, (pg - 1) * lim],
  );
  const total = Number(cnt && cnt.total) || 0;
  return {
    items: await withDays(rows),
    pagination: { page: pg, limit: lim, total, total_pages: Math.max(Math.ceil(total / lim), 1) },
  };
};

const countByStatus = async ({ employeeId } = {}) => {
  const [rows] = await db.query(
    `SELECT status, COUNT(*) AS c FROM leave_requests${employeeId ? " WHERE employee_id = ?" : ""} GROUP BY status`,
    employeeId ? [employeeId] : [],
  );
  const out = { PENDING: 0, APPROVED: 0, REJECTED: 0, CANCELLED: 0 };
  for (const r of rows) out[r.status] = Number(r.c) || 0;
  return out;
};

// active users who may approve leave: Admin / Super Admin, or APPROVE_LEAVE_REQUEST
const getApproverIds = async (conn, exceptUserId) => {
  const [rows] = await conn.query(
    `SELECT DISTINCT u.id
     FROM users u
     LEFT JOIN roles r ON r.id = u.role_id
     WHERE u.is_active = 1 AND u.id <> ?
       AND (r.name IN ('ADMIN', 'SUPER_ADMIN')
            OR EXISTS (SELECT 1 FROM user_permissions up
                       JOIN permissions p ON p.id = up.permission_id
                       WHERE up.user_id = u.id AND up.is_allowed = 1 AND p.code = 'APPROVE_LEAVE_REQUEST'))`,
    [exceptUserId],
  );
  return rows.map((r) => Number(r.id));
};

// creates missing LEAVE_SUBMITTED notifications for pending requests,
// e.g. when the approve permission was given after the leave was submitted
const syncApproverNotifications = async (userId) => {
  await db.query(
    `INSERT INTO beat_notifications
       (user_id, plan_id, ref_id, type, title, message, created_at)
     SELECT me.id, NULL, lr.id, 'LEAVE_SUBMITTED',
            LEFT(CONCAT('Leave request from ', COALESCE(NULLIF(e.name, ''), 'an employee')), 255),
            LEFT(CONCAT(
              COALESCE(NULLIF(e.name, ''), 'An employee'), ' applied for leave on ',
              DATE_FORMAT(lr.from_date, '%d-%m-%Y'),
              IF(lr.from_date = lr.to_date, '', CONCAT(' to ', DATE_FORMAT(lr.to_date, '%d-%m-%Y'))),
              ' (', CAST(lr.total_days AS UNSIGNED), IF(lr.total_days = 1, ' day', ' days'), '). Reason: ',
              lr.reason
            ), 1000),
            lr.created_at
     FROM leave_requests lr
     JOIN users e ON e.id = lr.employee_id
     JOIN users me ON me.id = ? AND me.is_active = 1
     LEFT JOIN roles r ON r.id = me.role_id
     LEFT JOIN beat_notifications bn
            ON bn.user_id = me.id AND bn.ref_id = lr.id
           AND bn.plan_id IS NULL AND bn.type = 'LEAVE_SUBMITTED'
     WHERE lr.status = 'PENDING'
       AND lr.employee_id <> me.id
       AND bn.id IS NULL
       AND (r.name IN ('ADMIN', 'SUPER_ADMIN')
            OR EXISTS (SELECT 1 FROM user_permissions up
                       JOIN permissions p ON p.id = up.permission_id
                       WHERE up.user_id = me.id AND up.is_allowed = 1
                         AND p.code = 'APPROVE_LEAVE_REQUEST'))`,
    [userId],
  );
};

module.exports = {
  lockEmployee,
  findActiveDays,
  getAttendanceInRange,
  getHolidaysInRange,
  insertRequest,
  insertDays,
  getRequestForUpdate,
  getDaysForUpdate,
  updateDay,
  setDaysStatus,
  decideRequest,
  cancelRequest,
  insertLeaveAttendance,
  convertAbsentToLeave,
  getById,
  list,
  countByStatus,
  getApproverIds, syncApproverNotifications
};

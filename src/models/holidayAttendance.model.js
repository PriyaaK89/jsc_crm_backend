// models/holidayAttendance.model.js — NEW (Package X, Dec 2026)
// Holiday attendance permission: on a declared company holiday (a Sunday festival included -
// CHANGED 25 Dec; a normal Sunday is not in the calendar), an employee
// marks attendance only after a request for that date has been APPROVED by a user with the
// APPROVE_HOLIDAY_ATTENDANCE permission (Admin / Super Admin always). Table
// holiday_attendance_requests (SQL X1). Before X1 nothing changes: attendance works as today.
const db = require("../config/db");

// ------------------------------------------------------------------ schema probe
// found = remembered; missing = probed again after 60 s (same rule as beatArea.model.js)
let probeState = null;
const installed = async () => {
  if (probeState && (probeState.ok || Date.now() - probeState.at < 60000)) return probeState.ok;
  let ok = false;
  try {
    await db.query(
      "SELECT id, employee_id, holiday_date, holiday_name, reason, status, decided_by, decided_at, decision_remark, created_at FROM holiday_attendance_requests LIMIT 0",
    );
    ok = true;
  } catch (e) {
    ok = false;
  }
  probeState = { ok, at: Date.now() };
  return ok;
};

// ------------------------------------------------------------------ holidays
// the declared holiday of a date (null = no holiday)
// NEW (Sunday approval, Dec 2026): every Sunday needs the same permission as a holiday.
// A Sunday that is not in the Holiday Calendar is returned as { id: null, holiday_name: "Sunday" };
// a festival declared on a Sunday keeps its own name. Used ONLY by the holiday-attendance workflow.
const SUNDAY_NAME = "Sunday";
const SUNDAYS_AHEAD_DAYS = 35; // upcoming Sundays offered in the APK list (about 5)
const isSunday = (ymd) => {
  const [y, m, d] = String(ymd).slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 0;
};
const sundayRow = (ymd) => ({ id: null, d: String(ymd).slice(0, 10), holiday_name: SUNDAY_NAME, is_sunday: true });

const getHoliday = async (ymd, runner = db) => {
  const [rows] = await runner.query(
    `SELECT id, DATE_FORMAT(holiday_date, '%Y-%m-%d') AS d, holiday_name
       FROM company_holidays WHERE holiday_date = ? ORDER BY id LIMIT 1`,
    [ymd],
  );
  if (rows[0]) return rows[0];
  return isSunday(ymd) ? sundayRow(ymd) : null; // NEW (Sunday approval)
};

// every declared holiday from..to (CHANGED 25 Dec: Sunday festivals included; the name is kept)
const listWorkdayHolidays = async (from, to) => {
  const [rows] = await db.query(
    `SELECT id, DATE_FORMAT(holiday_date, '%Y-%m-%d') AS d, holiday_name
       FROM company_holidays
      WHERE holiday_date BETWEEN ? AND ?
      ORDER BY holiday_date, id`,
    [from, to],
  );
  // NEW (Sunday approval): upcoming Sundays without a declared holiday, for the next ~5 weeks
  const declared = new Set(rows.map((r) => r.d));
  const [y, m, d] = String(from).slice(0, 10).split("-").map(Number);
  const out = [...rows];
  for (let i = 0; i <= SUNDAYS_AHEAD_DAYS; i += 1) {
    const day = new Date(Date.UTC(y, m - 1, d + i)).toISOString().slice(0, 10);
    if (day > String(to).slice(0, 10)) break;
    if (isSunday(day) && !declared.has(day)) out.push(sundayRow(day));
  }
  return out.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
};

// ------------------------------------------------------------------ requests
const SELECT = `
  SELECT r.id, r.employee_id, e.name AS employee_name, jr.name AS job_role,
         e.reporting_under AS reporting_manager_id, m.name AS reporting_manager_name,
         DATE_FORMAT(r.holiday_date, '%Y-%m-%d') AS holiday_date, r.holiday_name, r.reason, r.status,
         r.decided_by, d.name AS decided_by_name,
         DATE_FORMAT(CONVERT_TZ(r.decided_at, @@session.time_zone, '+05:30'), '%Y-%m-%d %H:%i:%s') AS decided_at,
         r.decision_remark,
         DATE_FORMAT(CONVERT_TZ(r.created_at, @@session.time_zone, '+05:30'), '%Y-%m-%d %H:%i:%s') AS created_at
    FROM holiday_attendance_requests r
    JOIN users e ON e.id = r.employee_id
    LEFT JOIN job_roles jr ON jr.id = e.job_role_id
    LEFT JOIN users m ON m.id = e.reporting_under
    LEFT JOIN users d ON d.id = r.decided_by`;

const getById = async (id, runner = db) => {
  const [rows] = await runner.query(`${SELECT} WHERE r.id = ?`, [id]);
  return rows[0] || null;
};

// the employee's PENDING / APPROVED request for a date (one at most)
const findLive = async (employeeId, ymd, runner = db) => {
  const [rows] = await runner.query(
    `SELECT id, status FROM holiday_attendance_requests
      WHERE employee_id = ? AND holiday_date = ? AND status IN ('PENDING', 'APPROVED')
      ORDER BY id DESC LIMIT 1`,
    [employeeId, ymd],
  );
  return rows[0] || null;
};

const insertRequest = async (conn, { employeeId, holidayDate, holidayName, reason }) => {
  const [res] = await conn.query(
    `INSERT INTO holiday_attendance_requests (employee_id, holiday_date, holiday_name, reason, status)
     VALUES (?, ?, ?, ?, 'PENDING')`,
    [employeeId, holidayDate, String(holidayName || "").slice(0, 255), reason],
  );
  return res.insertId;
};

const decide = async (conn, id, { status, decidedBy, remark }) => {
  const [res] = await conn.query(
    `UPDATE holiday_attendance_requests
        SET status = ?, decided_by = ?, decided_at = NOW(), decision_remark = ?
      WHERE id = ? AND status = 'PENDING'`,
    [status, decidedBy, remark || null, id],
  );
  return res.affectedRows;
};

const cancel = async (conn, id, employeeId) => {
  const [res] = await conn.query(
    `UPDATE holiday_attendance_requests SET status = 'CANCELLED', decided_by = ?, decided_at = NOW()
      WHERE id = ? AND employee_id = ? AND status = 'PENDING'`,
    [employeeId, id, employeeId],
  );
  return res.affectedRows;
};

const listMine = async (employeeId, { limit = 50 } = {}) => {
  const [rows] = await db.query(`${SELECT} WHERE r.employee_id = ? ORDER BY r.holiday_date DESC, r.id DESC LIMIT ?`, [
    employeeId,
    limit,
  ]);
  return rows;
};

// approver / viewer list (every employee: the approvers are company-wide, like leave)
// CHANGED (Dec 2026): managerOf = a reporting manager without the approve / view permission
// sees only the requests of his DIRECT reports (users.reporting_under = managerOf)
const list = async ({ status = "", search = "", page = 1, limit = 20, managerOf = null }) => {
  const where = [];
  const params = [];
  if (managerOf) {
    where.push("e.reporting_under = ?");
    params.push(managerOf);
  }
  if (["PENDING", "APPROVED", "REJECTED", "CANCELLED"].includes(status)) {
    where.push("r.status = ?");
    params.push(status);
  }
  if (search) {
    where.push("(e.name LIKE ? OR r.holiday_name LIKE ?)");
    params.push(`%${search}%`, `%${search}%`);
  }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const [[cnt]] = await db.query(
    `SELECT COUNT(*) AS n FROM holiday_attendance_requests r JOIN users e ON e.id = r.employee_id ${w}`,
    params,
  );
  const [rows] = await db.query(
    `${SELECT} ${w}
      ORDER BY CASE WHEN r.status = 'PENDING' THEN 0 ELSE 1 END, r.holiday_date DESC, r.id DESC
      LIMIT ? OFFSET ?`,
    [...params, limit, (page - 1) * limit],
  );
  return { rows, total: Number(cnt.n) || 0 };
};

const countPending = async (managerOf = null) => {
  const [[r]] = managerOf
    ? await db.query(
      `SELECT COUNT(*) AS n FROM holiday_attendance_requests r JOIN users e ON e.id = r.employee_id
        WHERE r.status = 'PENDING' AND e.reporting_under = ?`,
      [managerOf],
    )
    : await db.query("SELECT COUNT(*) AS n FROM holiday_attendance_requests WHERE status = 'PENDING'");
  return Number(r.n) || 0;
};

// NEW (Dec 2026): number of active direct reports (a user with reports is a reporting manager)
const countDirectReports = async (managerId) => {
  const [[r]] = await db.query(
    "SELECT COUNT(*) AS n FROM users WHERE reporting_under = ? AND is_active = 1",
    [managerId],
  );
  return Number(r.n) || 0;
};

// ------------------------------------------------------------------ people
// approvers: active Admin / Super Admin + users with APPROVE_HOLIDAY_ATTENDANCE (not the employee)
const getApproverIds = async (runner, exceptUserId) => {
  const [rows] = await runner.query(
    `SELECT DISTINCT u.id
       FROM users u
       LEFT JOIN roles r ON r.id = u.role_id
      WHERE u.is_active = 1 AND u.id <> ?
        AND (r.name IN ('ADMIN', 'SUPER_ADMIN')
             OR EXISTS (SELECT 1 FROM user_permissions up
                          JOIN permissions p ON p.id = up.permission_id
                         WHERE up.user_id = u.id AND up.is_allowed = 1 AND p.code = 'APPROVE_HOLIDAY_ATTENDANCE'))`,
    [exceptUserId],
  );
  return rows.map((r) => Number(r.id));
};

const getEmployee = async (employeeId, runner = db) => {
  const [rows] = await runner.query(
    `SELECT u.id, u.name, u.is_active, u.reporting_under, m.is_active AS manager_active
       FROM users u LEFT JOIN users m ON m.id = u.reporting_under WHERE u.id = ?`,
    [employeeId],
  );
  return rows[0] || null;
};

// ------------------------------------------------------------------ attendance check
// true = the employee may mark attendance on this holiday date
const hasApproved = async (employeeId, ymd) => {
  const [rows] = await db.query(
    `SELECT id FROM holiday_attendance_requests
      WHERE employee_id = ? AND holiday_date = ? AND status = 'APPROVED' LIMIT 1`,
    [employeeId, ymd],
  );
  return rows.length > 0;
};

module.exports = {
  installed,
  getHoliday,
  listWorkdayHolidays,
  isSunday, // NEW (Sunday approval)
  getById,
  findLive,
  insertRequest,
  decide,
  cancel,
  listMine,
  list,
  countPending,
  getApproverIds,
  getEmployee,
  countDirectReports, // NEW (Dec 2026)
  hasApproved,
};

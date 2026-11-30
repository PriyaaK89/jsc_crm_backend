/**
 * Paid-leave rule: one paid leave DAY per employee per calendar month.
 *
 * Of an employee's leave days in a month, only the one that was APPROVED FIRST is
 * paid basic salary (per-day salary). Every other leave day of that month is unpaid
 * (basic 0). TA, DA and expenses are never paid on a leave day, the paid one included.
 *
 * "Approved first" is when the leave request was approved
 * (leave_requests.decided_at, linked through leave_request_days.attendance_id).
 * A leave row that has no approved request behind it (an old "Leave Today" row
 * from before leave requests existed) counts by the time the row was created.
 * Ties go to the earlier leave date. Because the order is the approval time,
 * approving another leave later never moves the paid day.
 *
 * Used by generateDailySalaryInternal() in controllers/empAttendance.controller.js.
 */
const db = require("../config/db");

const PAID_LEAVE_DAYS_PER_MONTH = 1;

const ymd = (d) => String(d || "").slice(0, 10);

/** first and last date of the month of a YYYY-MM-DD date */
const monthBounds = (dateStr) => {
  const [y, m] = ymd(dateStr).split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, "0");
  return { from: `${y}-${mm}-01`, to: `${y}-${mm}-${String(last).padStart(2, "0")}` };
};

const ORDERED_SQL = `
  SELECT DATE_FORMAT(ea.attendance_date, '%Y-%m-%d') AS leave_date,
         MIN(COALESCE(lr.decided_at, ea.created_at)) AS approved_at
  FROM emp_attendance ea
  LEFT JOIN leave_request_days lrd
         ON lrd.attendance_id = ea.id AND lrd.day_status = 'APPROVED'
  LEFT JOIN leave_requests lr
         ON lr.id = lrd.leave_request_id AND lr.status = 'APPROVED'
  WHERE ea.employee_id = ?
    AND ea.attendance_date BETWEEN ? AND ?
    AND (ea.status = 'leave' OR ea.attendance_unit = 'leave')
  GROUP BY ea.id, ea.attendance_date, ea.created_at
  ORDER BY approved_at ASC, leave_date ASC, ea.id ASC`;

// before the leave-request tables exist: creation order of the leave rows
const FALLBACK_SQL = `
  SELECT DATE_FORMAT(ea.attendance_date, '%Y-%m-%d') AS leave_date,
         ea.created_at AS approved_at
  FROM emp_attendance ea
  WHERE ea.employee_id = ?
    AND ea.attendance_date BETWEEN ? AND ?
    AND (ea.status = 'leave' OR ea.attendance_unit = 'leave')
  ORDER BY ea.created_at ASC, ea.attendance_date ASC, ea.id ASC`;

/**
 * The employee's leave days of that month, in "approved first" order.
 * @returns {Promise<Array<{leave_date: string, approved_at: string}>>}
 */
const getOrderedLeaveDays = async (employeeId, dateStr, conn = db) => {
  const { from, to } = monthBounds(dateStr);
  try {
    const [rows] = await conn.query(ORDERED_SQL, [employeeId, from, to]);
    return rows;
  } catch (e) {
    if (e && (e.code === "ER_NO_SUCH_TABLE" || e.errno === 1146)) {
      const [rows] = await conn.query(FALLBACK_SQL, [employeeId, from, to]);
      return rows;
    }
    throw e;
  }
};

/** the paid leave date(s) of that month */
const getPaidLeaveDates = async (employeeId, dateStr, conn = db) => {
  const rows = await getOrderedLeaveDays(employeeId, dateStr, conn);
  return rows.slice(0, PAID_LEAVE_DAYS_PER_MONTH).map((r) => r.leave_date);
};

/** true when this leave day is the month's paid leave day */
const isPaidLeaveDay = async (employeeId, dateStr, conn = db) => {
  const paid = await getPaidLeaveDates(employeeId, dateStr, conn);
  return paid.includes(ymd(dateStr));
};

module.exports = {
  PAID_LEAVE_DAYS_PER_MONTH,
  monthBounds,
  getOrderedLeaveDays,
  getPaidLeaveDates,
  isPaidLeaveDay,
};

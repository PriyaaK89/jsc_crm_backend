// Re-checks one employee's attendance for one date after a visit of that date changed
// verification status (Verified / Not Verified).
//
// The only attendance rule that depends on visits is the existing Day Over rule:
//   field work + fewer than MIN_FIELD_VISITS visits -> the day counts as HALF.
// Not Verified visits no longer count, so:
//   * a FULL field day that drops below MIN_FIELD_VISITS counted visits becomes HALF;
//   * a day that was turned HALF by an earlier verification change goes back to FULL once
//     MIN_FIELD_VISITS counted visits exist again (only then: a day that was half for any
//     other reason - short working hours, auto close at midnight - is never upgraded).
// After a change the daily salary of that date is regenerated with the existing
// generateDailySalaryInternal(), which already keeps payment holds / edited values.
// Nothing is changed for a date whose salary month is locked (processed payroll), for a
// day that is not closed yet (Day Over will count only counted visits anyway) or for
// non-field work.
const db = require("../config/db");
const { isMonthLocked } = require("../models/empPaymentHold.model");

const MIN_FIELD_VISITS = 4;

const countCountedVisits = async (employeeId, date) => {
  const [[row]] = await db.query(
    `SELECT COUNT(*) AS c FROM visits
     WHERE user_id = ?
       AND created_at >= ? AND created_at < DATE_ADD(?, INTERVAL 1 DAY)
       AND verification_status <> 'NOT_VERIFIED'`,
    [employeeId, date, date],
  );
  return Number(row && row.c) || 0;
};

// the last unit change made by visit verification on this attendance row
const lastVerificationChange = async (attendanceId) => {
  const [rows] = await db.query(
    `SELECT attendance_unit_before, attendance_unit_after
     FROM visit_verification_log
     WHERE attendance_id = ? AND attendance_unit_after IS NOT NULL
       AND attendance_unit_before IS NOT NULL
       AND attendance_unit_after <> attendance_unit_before
     ORDER BY id DESC
     LIMIT 1`,
    [attendanceId],
  );
  return rows[0] || null;
};

/**
 * @returns {Promise<{attendance_id:number|null, unit_before:string|null, unit_after:string|null,
 *                    changed:boolean, salary_regenerated:boolean, counted_visits:number|null, note:string}>}
 */
const recalcDayAfterVisitVerification = async (employeeId, date) => {
  const out = {
    attendance_id: null,
    unit_before: null,
    unit_after: null,
    changed: false,
    salary_regenerated: false,
    counted_visits: null,
    note: "",
  };

  const [[att]] = await db.query(
    `SELECT id, status, work_type, attendance_unit
     FROM emp_attendance WHERE employee_id = ? AND attendance_date = ?`,
    [employeeId, date],
  );
  if (!att) {
    out.note = "No attendance for that date; nothing to recalculate";
    return out;
  }
  out.attendance_id = att.id;
  out.unit_before = att.attendance_unit || null;
  out.unit_after = att.attendance_unit || null;

  if (att.work_type !== "field") {
    out.note = "Not field work; visits do not affect this day";
    return out;
  }
  if (att.status !== "day_over") {
    out.note = "Day Over not submitted yet; Day Over will count only verified / pending visits";
    return out;
  }
  if (await isMonthLocked(employeeId, date)) {
    out.note = "Salary month is locked; attendance and salary were not changed";
    return out;
  }

  const counted = await countCountedVisits(employeeId, date);
  out.counted_visits = counted;

  let target = null;
  if (counted < MIN_FIELD_VISITS && att.attendance_unit === "full") {
    target = "half";
  } else if (counted >= MIN_FIELD_VISITS && att.attendance_unit === "half") {
    const last = await lastVerificationChange(att.id);
    if (last && last.attendance_unit_before === "full" && last.attendance_unit_after === "half") {
      target = "full";
    }
  }

  if (!target) {
    out.note = `No change (${counted} counted visit(s), day is ${att.attendance_unit || "-"})`;
    return out;
  }

  const [upd] = await db.query(
    `UPDATE emp_attendance SET attendance_unit = ? WHERE id = ? AND attendance_unit = ?`,
    [target, att.id, att.attendance_unit],
  );
  if (!upd || !upd.affectedRows) {
    out.note = "Attendance changed in the meantime; not recalculated";
    return out;
  }
  out.unit_after = target;
  out.changed = true;
  out.note =
    target === "half"
      ? `Only ${counted} counted visit(s) (minimum ${MIN_FIELD_VISITS}); day changed from full to half`
      : `${counted} counted visit(s) again; day restored from half to full`;

  try {
    // required here (not at the top) so the attendance controller can be loaded first
    const { generateDailySalaryInternal } = require("../controllers/empAttendance.controller");
    await generateDailySalaryInternal(employeeId, date);
    out.salary_regenerated = true;
  } catch (e) {
    console.error("Daily salary regeneration after visit verification failed:", employeeId, date, e.message);
    out.note += "; daily salary could not be regenerated (see server log)";
  }
  return out;
};

module.exports = { recalcDayAfterVisitVerification, countCountedVisits, MIN_FIELD_VISITS };

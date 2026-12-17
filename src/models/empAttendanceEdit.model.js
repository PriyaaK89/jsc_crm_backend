// models/empAttendanceEdit.model.js — NEW (Admin attendance edit, Dec 2026)
// Reads and writes one emp_attendance row for the CRM "Edit Attendance" screen and keeps an
// audit trail in emp_attendance_edit_log (created by sql/ATT1_attendance_edit.sql).
//
// Times: check_in_time / check_out_time are stored in UTC. The APK screen
// (getMyTodayAttendance: DATE_FORMAT(... '%Y-%m-%dT%H:%i:%s.000Z')) and the Attendance Report
// (formatTime(...`Z`)) already read them as UTC, so this file reads and writes UTC as well.
const db = require("../config/db");

// One attendance row with the fields the edit screen shows (times as UTC ISO strings)
exports.getAttendanceForEdit = async (attendanceId, connection = db, forUpdate = false) => {
  const [rows] = await connection.query(
    `SELECT
       ea.id,
       ea.employee_id,
       u.name AS employee_name,
       DATE_FORMAT(ea.attendance_date, '%Y-%m-%d') AS attendance_date,
       ea.status,
       ea.attendance_unit,
       ea.working_minutes,
       ea.late_login,
       DATE_FORMAT(ea.check_in_time, '%Y-%m-%dT%H:%i:%s.000Z')  AS check_in_time,
       DATE_FORMAT(ea.check_out_time, '%Y-%m-%dT%H:%i:%s.000Z') AS check_out_time,
       ea.odometer_reading,
       ea.day_over_odometer_reading,
       ea.travel_mode,
       ea.work_type,
       ea.field_work_type,
       ea.vehicle_type,
       ea.location_off_count
     FROM emp_attendance ea
     JOIN users u ON u.id = ea.employee_id
     WHERE ea.id = ?${forUpdate ? " FOR UPDATE" : ""}`,
    [attendanceId],
  );
  return rows[0] || null;
};

// Updates only the columns given in `fields` ({ column: value }); column names come from the
// controller's fixed list, never from the request.
exports.updateAttendanceFields = async (connection, attendanceId, fields) => {
  const columns = Object.keys(fields);
  if (!columns.length) return 0;
  const setSql = columns.map((c) => `${c} = ?`).join(", ");
  const [result] = await connection.query(
    `UPDATE emp_attendance SET ${setSql} WHERE id = ?`,
    [...columns.map((c) => fields[c]), attendanceId],
  );
  return result.affectedRows;
};

exports.insertEditLog = async (connection, {
  attendanceId, employeeId, attendanceDate, changedFields, before, after, reason, editedBy,
}) => {
  const [result] = await connection.query(
    `INSERT INTO emp_attendance_edit_log
       (attendance_id, employee_id, attendance_date, changed_fields, before_values, after_values,
        reason, edited_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      attendanceId,
      employeeId,
      attendanceDate,
      changedFields.join(","),
      JSON.stringify(before),
      JSON.stringify(after),
      reason,
      editedBy,
    ],
  );
  return result.insertId;
};

// After the daily salary was regenerated (outside the transaction), record the result
exports.markSalaryResult = async (logId, salaryRegenerated) => {
  await db.query(
    `UPDATE emp_attendance_edit_log SET salary_regenerated = ? WHERE id = ?`,
    [salaryRegenerated ? 1 : 0, logId],
  );
};

exports.getEditHistory = async (attendanceId) => {
  const [rows] = await db.query(
    `SELECT l.id, l.changed_fields, l.before_values, l.after_values, l.reason,
            l.salary_regenerated,
            DATE_FORMAT(l.edited_at, '%Y-%m-%dT%H:%i:%s') AS edited_at,
            l.edited_by, u.name AS edited_by_name
     FROM emp_attendance_edit_log l
     LEFT JOIN users u ON u.id = l.edited_by
     WHERE l.attendance_id = ?
     ORDER BY l.id DESC
     LIMIT 50`,
    [attendanceId],
  );
  return rows;
};

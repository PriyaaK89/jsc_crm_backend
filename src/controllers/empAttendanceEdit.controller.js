// controllers/empAttendanceEdit.controller.js — NEW (Admin attendance edit, Dec 2026)
// CRM "Edit Attendance" for attendance the employee submitted from the Flutter APK.
// Who: Admin / Super Admin (pass automatically) and users with EDIT_EMP_ATTENDANCE
// (checked by the route, i.e. on the server).
//
// Editable: Login Time, Logout Time, Attendance Unit, Odometer Reading, Day-Over Odometer
// Reading, Travel Mode, Work Type, Field Work Type (Local / Tour), Vehicle Type, Location Off Count.
// An ABSENT day (row made by the midnight job: status 'absent', no login) can be turned into a
// worked day: login, logout and work type are then required, the status becomes 'day_over'
// (as after Day Over) and the daily salary is generated from the new values.
// Calculated, never typed: Total Working Hours (logout - login, same formula as Day Over),
// Late Login (same rule as Day Over: utils/attendanceCalculator), Total KM (Day-Over Odometer -
// Odometer, as every report already calculates it; there is no Total KM column).
//
// Rules kept from the existing code (nothing new is invented):
//   * work type office / field / wfh; travel mode public / private / company (markAttendance)
//   * vehicle type two_wheeler / four_wheeler (the APK's values; salary TA reads these two)
//   * odometer readings are exactly 6 digits; the Day-Over reading cannot be lower than the
//     start reading; field + private travel needs both readings once the day is closed (Day Over)
//   * Marketing employees (department 2) cannot be Office Sitting (markAttendance)
//   * leave / holiday / week-off days are not changed here (adminMarkFullDay)
//   * a locked salary month is not changed (adminMarkFullDay / Payment Hold)
// After a change the daily salary of that date is regenerated with the existing
// generateDailySalaryInternal(), which keeps Payment Hold edits and holds as they are.
const db = require("../config/db");
const EditModel = require("../models/empAttendanceEdit.model");
const { calculateAttendanceUnit } = require("../utils/attendanceCalculator");
const { isMonthLocked } = require("../models/empPaymentHold.model");

const WORK_TYPES = ["office", "field", "wfh"];
const FIELD_WORK_TYPES = ["city", "tour"]; // APK "Working Area": city = Local, tour = Tour
const TRAVEL_MODES = ["public", "private", "company"];
const VEHICLE_TYPES = ["two_wheeler", "four_wheeler"];
const UNIT_CHOICES = ["full", "half", "absent"]; // "auto" = calculate from working hours
const PROTECTED = ["leave", "holiday", "week_off", "WEEK_OFF"];
const MARKETING_DEPARTMENT_ID = 2;
const ODOMETER_RE = /^\d{6}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MAX_LOCATION_OFF = 99;

// Fields that change the daily salary (location_off_count does not)
const SALARY_FIELDS = [
  "check_in_time", "check_out_time", "working_minutes", "attendance_unit", "late_login",
  "odometer_reading", "day_over_odometer_reading", "travel_mode", "work_type", "vehicle_type", "status",
];

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const blank = (v) => v === undefined || v === null || String(v).trim() === "" ||
  ["null", "undefined"].includes(String(v).trim());

// "HH:mm" in IST on the attendance date -> Date
const istDate = (date, hhmm) => new Date(`${date}T${hhmm}:00+05:30`);

// Date -> "YYYY-MM-DD HH:mm:ss" in UTC (how check_in_time / check_out_time are stored)
const toUtcSql = (d) => d.toISOString().slice(0, 19).replace("T", " ");

// UTC ISO string from the model -> "HH:mm" in IST
const istHHMM = (iso) => {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false });
};

const istDateOf = (iso) => {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }); // YYYY-MM-DD
};

const totalKm = (start, end) => {
  if (blank(start) || blank(end)) return null;
  const km = Number(end) - Number(start);
  return Number.isFinite(km) ? km : null;
};

const isProtectedDay = (row) => PROTECTED.includes(row.status) || PROTECTED.includes(row.attendance_unit);

// The row as the edit screen shows it
const present = (row, monthLocked) => ({
  attendance_id: row.id,
  employee_id: row.employee_id,
  employee_name: row.employee_name,
  attendance_date: row.attendance_date,
  status: row.status,
  attendance_unit: row.attendance_unit,
  working_minutes: row.working_minutes,
  late_login: row.late_login === null || row.late_login === undefined ? null : Number(row.late_login) === 1,
  login_time: istHHMM(row.check_in_time),
  logout_time: istHHMM(row.check_out_time),
  logout_date: istDateOf(row.check_out_time),
  check_in_time_utc: row.check_in_time,
  check_out_time_utc: row.check_out_time,
  odometer_reading: row.odometer_reading,
  day_over_odometer_reading: row.day_over_odometer_reading,
  total_km: totalKm(row.odometer_reading, row.day_over_odometer_reading),
  travel_mode: row.travel_mode,
  work_type: row.work_type,
  field_work_type: row.field_work_type,
  vehicle_type: row.vehicle_type,
  location_off_count: Number(row.location_off_count) || 0,
  month_locked: monthLocked,
  protected_day: isProtectedDay(row),
  absent_day: row.status === "absent",
  // what this row allows (the server checks the same rules again on save)
  editable: {
    attendance_fields: !monthLocked && !isProtectedDay(row),
    location_off_count: true,
  },
});

const OPTIONS = {
  work_types: WORK_TYPES,
  field_work_types: FIELD_WORK_TYPES,
  travel_modes: TRAVEL_MODES,
  vehicle_types: VEHICLE_TYPES,
  attendance_units: ["auto", ...UNIT_CHOICES],
};

const parseId = (value) => {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, "Invalid attendance id");
  return id;
};

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ success: false, message: err.message, ...err.extra });
    }
    console.error("Attendance edit error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * GET /attendance-edit/:attendanceId
 */
exports.getAttendanceForEdit = handle(async (req, res) => {
  const id = parseId(req.params.attendanceId);
  const row = await EditModel.getAttendanceForEdit(id);
  if (!row) throw new HttpError(404, "Attendance not found");
  const locked = await isMonthLocked(row.employee_id, row.attendance_date);
  return res.json({ success: true, data: present(row, locked), options: OPTIONS });
});

/**
 * GET /attendance-edit/:attendanceId/history
 */
exports.getEditHistory = handle(async (req, res) => {
  const id = parseId(req.params.attendanceId);
  const rows = await EditModel.getEditHistory(id);
  const parse = (s) => { try { return JSON.parse(s); } catch (_) { return null; } };
  return res.json({
    success: true,
    data: rows.map((r) => ({
      ...r,
      changed_fields: r.changed_fields ? String(r.changed_fields).split(",") : [],
      before_values: parse(r.before_values),
      after_values: parse(r.after_values),
      salary_regenerated: r.salary_regenerated === null ? null : Number(r.salary_regenerated) === 1,
    })),
  });
});

/**
 * PUT /attendance-edit/:attendanceId
 * Body (send only what changes; every field is optional except reason):
 *   login_time "HH:mm" (IST), logout_time "HH:mm" (IST), logout_next_day true|false,
 *   attendance_unit "auto"|"full"|"half"|"absent",
 *   odometer_reading "123456"|"" , day_over_odometer_reading "123456"|"",
 *   travel_mode, work_type, field_work_type "city"|"tour", vehicle_type ("" clears travel mode / vehicle type),
 *   location_off_count 0..99, reason (required)
 */
exports.updateAttendance = handle(async (req, res) => {
  const id = parseId(req.params.attendanceId);
  const body = req.body || {};
  const reason = String(body.reason || "").trim();
  if (reason.length < 3) throw new HttpError(400, "Reason is required (at least 3 characters)");
  if (reason.length > 500) throw new HttpError(400, "Reason can be at most 500 characters");

  const connection = await db.getConnection();
  let committed = false;
  let result;
  try {
    await connection.beginTransaction();

    const row = await EditModel.getAttendanceForEdit(id, connection, true);
    if (!row) throw new HttpError(404, "Attendance not found");
    const date = row.attendance_date;

    // ---------- current values ----------
    const cur = {
      check_in: row.check_in_time ? new Date(row.check_in_time) : null,
      check_out: row.check_out_time ? new Date(row.check_out_time) : null,
      odometer_reading: blank(row.odometer_reading) ? null : String(row.odometer_reading).trim(),
      day_over_odometer_reading: blank(row.day_over_odometer_reading) ? null : String(row.day_over_odometer_reading).trim(),
      travel_mode: blank(row.travel_mode) ? null : row.travel_mode,
      work_type: blank(row.work_type) ? null : row.work_type,
      field_work_type: blank(row.field_work_type) ? null : row.field_work_type,
      vehicle_type: blank(row.vehicle_type) ? null : row.vehicle_type,
      location_off_count: Number(row.location_off_count) || 0,
    };
    const next = { ...cur };
    const touched = new Set();

    // ---------- read the request ----------
    if (body.login_time !== undefined) {
      const t = String(body.login_time || "").trim();
      if (!TIME_RE.test(t)) throw new HttpError(400, "Login time must be HH:mm (24-hour, IST)");
      next.check_in = istDate(date, t);
      touched.add("login_time");
    }
    if (body.logout_time !== undefined) {
      const t = String(body.logout_time || "").trim();
      if (t === "") {
        if (cur.check_out) throw new HttpError(400, "Logout time cannot be removed once the day is closed");
      } else {
        if (!TIME_RE.test(t)) throw new HttpError(400, "Logout time must be HH:mm (24-hour, IST)");
        const out = istDate(date, t);
        if (body.logout_next_day === true || body.logout_next_day === "true") out.setUTCDate(out.getUTCDate() + 1);
        next.check_out = out;
        touched.add("logout_time");
      }
    }
    ["odometer_reading", "day_over_odometer_reading"].forEach((k) => {
      if (body[k] === undefined) return;
      const v = blank(body[k]) ? null : String(body[k]).trim();
      if (v !== null && !ODOMETER_RE.test(v)) {
        throw new HttpError(400, "Odometer reading must be exactly 6 digits (for example 012345)", { code: "ODOMETER_INVALID", field: k });
      }
      next[k] = v;
      touched.add(k);
    });
    if (body.work_type !== undefined) {
      const v = String(body.work_type || "").trim();
      if (!WORK_TYPES.includes(v)) throw new HttpError(400, "Invalid work type");
      next.work_type = v;
      touched.add("work_type");
    }
    if (body.field_work_type !== undefined) {
      const v = blank(body.field_work_type) ? null : String(body.field_work_type).trim();
      if (v !== null && !FIELD_WORK_TYPES.includes(v)) throw new HttpError(400, "Invalid field work type (Local or Tour)");
      next.field_work_type = v;
      touched.add("field_work_type");
    }
    if (body.travel_mode !== undefined) {
      const v = blank(body.travel_mode) ? null : String(body.travel_mode).trim();
      if (v !== null && !TRAVEL_MODES.includes(v)) throw new HttpError(400, "Invalid travel mode");
      next.travel_mode = v;
      touched.add("travel_mode");
    }
    if (body.vehicle_type !== undefined) {
      const v = blank(body.vehicle_type) ? null : String(body.vehicle_type).trim().toLowerCase();
      if (v !== null && !VEHICLE_TYPES.includes(v)) throw new HttpError(400, "Invalid vehicle type");
      next.vehicle_type = v;
      touched.add("vehicle_type");
    }
    let unitChoice = null;
    if (body.attendance_unit !== undefined && !blank(body.attendance_unit)) {
      unitChoice = String(body.attendance_unit).trim();
      if (unitChoice !== "auto" && !UNIT_CHOICES.includes(unitChoice)) throw new HttpError(400, "Invalid attendance unit");
      touched.add("attendance_unit");
    }
    if (body.location_off_count !== undefined) {
      const n = Number(body.location_off_count);
      if (!Number.isInteger(n) || n < 0 || n > MAX_LOCATION_OFF) {
        throw new HttpError(400, `Location off count must be a whole number from 0 to ${MAX_LOCATION_OFF}`);
      }
      next.location_off_count = n;
      touched.add("location_off_count");
    }
    if (!touched.size) throw new HttpError(400, "Nothing to update");

    const attendanceTouched = [...touched].some((k) => k !== "location_off_count");

    // ---------- day / month checks ----------
    if (attendanceTouched && isProtectedDay(row)) {
      throw new HttpError(400, "Leave / holiday / week-off days cannot be changed here. Only Location Off Count can be edited.");
    }
    const locked = await isMonthLocked(row.employee_id, date, connection);
    if (attendanceTouched && locked) {
      throw new HttpError(400, "Salary for this month is locked. Unlock it before changing attendance.");
    }

    // ---------- rules ----------
    if (attendanceTouched) {
      if (row.status === "absent") {
        // absent day -> worked day: the full set the APK collects at Present + Day Over
        if (!next.check_in || !next.check_out) {
          throw new HttpError(400, "The employee was absent on this day. Enter both login time and logout time to mark the day as worked.");
        }
        if (!next.work_type) throw new HttpError(400, "Select the work type (Office, Field or Work From Home)");
      }
      if (!next.check_in) throw new HttpError(400, "Enter the login time");
      if (next.check_out && next.check_out <= next.check_in) {
        throw new HttpError(400, "Logout time must be after login time (tick 'next day' if the employee logged out after midnight)");
      }
      const now = new Date();
      if (next.check_in > now || (next.check_out && next.check_out > now)) {
        throw new HttpError(400, "Login / logout time cannot be in the future");
      }
      if (next.check_out && next.check_out - next.check_in > 24 * 60 * 60000) {
        throw new HttpError(400, "Working hours cannot be more than 24 hours");
      }
      if (unitChoice && unitChoice !== "auto" && !next.check_out) {
        throw new HttpError(400, "Attendance unit can be set only after the day is closed (enter a logout time)");
      }
      // same rule as markAttendance: field work needs a field work type
      if (next.work_type === "field" && !next.field_work_type && (touched.has("work_type") || touched.has("field_work_type"))) {
        throw new HttpError(400, "Select the Field Work Type (Local or Tour) for field work");
      }
      if (touched.has("work_type") && next.work_type === "office" && cur.work_type !== "office") {
        const [[u]] = await connection.query(`SELECT department_id FROM users WHERE id = ?`, [row.employee_id]);
        if (u && Number(u.department_id) === MARKETING_DEPARTMENT_ID) {
          throw new HttpError(400, "Marketing employees cannot be marked as Office Sitting. Please use Field work.");
        }
      }
      const privateField = next.work_type === "field" && next.travel_mode === "private";
      if (privateField && !next.odometer_reading) {
        throw new HttpError(400, "Odometer reading is required for field work with private travel");
      }
      if (privateField && next.check_out && !next.day_over_odometer_reading) {
        throw new HttpError(400, "Day-Over odometer reading is required for field work with private travel");
      }
      if (next.odometer_reading && next.day_over_odometer_reading &&
          Number(next.day_over_odometer_reading) < Number(next.odometer_reading)) {
        throw new HttpError(400, `Day-Over odometer reading (${next.day_over_odometer_reading}) cannot be less than the starting reading (${next.odometer_reading}).`, { code: "ODOMETER_LESS_THAN_START" });
      }
    }

    // ---------- calculate ----------
    const fields = {};
    const timesChanged = touched.has("login_time") || touched.has("logout_time");
    if (touched.has("login_time")) fields.check_in_time = toUtcSql(next.check_in);
    if (touched.has("logout_time")) fields.check_out_time = toUtcSql(next.check_out);

    let workingMinutes = row.working_minutes === null || row.working_minutes === undefined ? null : Number(row.working_minutes);
    let unit = row.attendance_unit;
    let late = row.late_login === null || row.late_login === undefined ? null : Number(row.late_login);
    let calculated = null;

    if (next.check_in && (timesChanged || unitChoice)) {
      if (next.check_out) {
        workingMinutes = Math.floor((next.check_out - next.check_in) / 60000); // same as Day Over
        calculated = calculateAttendanceUnit({ checkInTime: next.check_in, workingMinutes });
        late = calculated.late ? 1 : 0;
        unit = unitChoice && unitChoice !== "auto" ? unitChoice : (timesChanged || unitChoice === "auto" ? calculated.unit : unit);
        fields.working_minutes = workingMinutes;
        fields.attendance_unit = unit;
        fields.late_login = late;
      } else if (touched.has("login_time")) {
        // day still open: only the late flag follows the new login time
        calculated = calculateAttendanceUnit({ checkInTime: next.check_in, workingMinutes: 0 });
        late = calculated.late ? 1 : 0;
        fields.late_login = late;
      }
    }
    // closes the day, as Day Over does (an open 'present' day, or an 'absent' day now worked)
    if (touched.has("logout_time") && ["present", "absent"].includes(row.status)) fields.status = "day_over";

    ["odometer_reading", "day_over_odometer_reading", "travel_mode", "work_type", "field_work_type", "vehicle_type", "location_off_count"].forEach((k) => {
      if (touched.has(k) && next[k] !== cur[k]) fields[k] = next[k];
    });

    // only real changes are saved and logged
    const beforeRaw = {
      check_in_time: row.check_in_time, check_out_time: row.check_out_time, status: row.status,
      working_minutes: row.working_minutes, attendance_unit: row.attendance_unit, late_login: row.late_login,
      odometer_reading: cur.odometer_reading, day_over_odometer_reading: cur.day_over_odometer_reading,
      travel_mode: cur.travel_mode, work_type: cur.work_type, field_work_type: cur.field_work_type, vehicle_type: cur.vehicle_type,
      location_off_count: cur.location_off_count,
    };
    const asComparable = (k, v) => {
      if (v === null || v === undefined) return null;
      if (k === "check_in_time" || k === "check_out_time") return new Date(String(v).includes("T") ? v : `${String(v).replace(" ", "T")}Z`).getTime();
      if (["working_minutes", "late_login", "location_off_count"].includes(k)) return Number(v);
      return String(v);
    };
    Object.keys(fields).forEach((k) => {
      if (asComparable(k, fields[k]) === asComparable(k, beforeRaw[k])) delete fields[k];
    });
    const changed = Object.keys(fields);
    if (!changed.length) throw new HttpError(400, "No change: the values are the same as now");

    await EditModel.updateAttendanceFields(connection, id, fields);

    const before = {};
    const after = {};
    changed.forEach((k) => {
      before[k] = beforeRaw[k] === undefined ? null : beforeRaw[k];
      after[k] = (k === "check_in_time" || k === "check_out_time") ? `${String(fields[k]).replace(" ", "T")}.000Z` : fields[k];
    });
    const logId = await EditModel.insertEditLog(connection, {
      attendanceId: id,
      employeeId: row.employee_id,
      attendanceDate: date,
      changedFields: changed,
      before,
      after,
      reason,
      editedBy: req.user.id,
    });

    await connection.commit();
    committed = true;
    result = { logId, changed, calculated, workingMinutes, unit, late, row };
  } catch (err) {
    if (!committed) {
      try { await connection.rollback(); } catch (_) { /* ignore */ }
    }
    throw err;
  } finally {
    connection.release();
  }

  // ---------- regenerate that day's salary (outside the transaction, as Day Over does) ----------
  const salaryChanged = result.changed.some((k) => SALARY_FIELDS.includes(k));
  const updated = await EditModel.getAttendanceForEdit(id);
  let salaryRegenerated = false;
  let salaryNote = "Salary not affected (only Location Off Count changed)";
  if (salaryChanged) {
    if (!updated.check_out_time) {
      salaryNote = "Day is not closed yet: salary will be generated at Day Over";
    } else {
      try {
        // lazy require: empAttendance.controller is large and requires many modules
        const { generateDailySalaryInternal } = require("./empAttendance.controller");
        await generateDailySalaryInternal(Number(result.row.employee_id), result.row.attendance_date);
        salaryRegenerated = true;
        salaryNote = "Daily salary regenerated (Payment Hold edits and holds are kept)";
      } catch (e) {
        console.error("Attendance edit: salary regeneration failed", e);
        salaryNote = "Attendance saved, but the daily salary could not be regenerated. Use 'Regenerate salary' on this screen to retry.";
      }
    }
    try { await EditModel.markSalaryResult(result.logId, salaryRegenerated); } catch (e) { console.error(e); }
  }

  return res.json({
    success: true,
    message: salaryChanged && !salaryRegenerated && updated.check_out_time
      ? salaryNote
      : "Attendance updated",
    changed_fields: result.changed,
    calculated: result.calculated
      ? { working_minutes: result.workingMinutes, attendance_unit_suggested: result.calculated.unit, late_login: !!result.calculated.late }
      : null,
    salary_regenerated: salaryRegenerated,
    salary_note: salaryNote,
    data: present(updated, await isMonthLocked(updated.employee_id, updated.attendance_date)),
  });
});

/**
 * POST /attendance-edit/:attendanceId/regenerate-salary
 * Retry after "the daily salary could not be regenerated". Same checks as a save.
 */
exports.regenerateSalary = handle(async (req, res) => {
  const id = parseId(req.params.attendanceId);
  const row = await EditModel.getAttendanceForEdit(id);
  if (!row) throw new HttpError(404, "Attendance not found");
  if (isProtectedDay(row)) throw new HttpError(400, "Leave / holiday / week-off days are not regenerated here");
  if (!row.check_out_time) throw new HttpError(400, "Day is not closed yet: salary will be generated at Day Over");
  if (await isMonthLocked(row.employee_id, row.attendance_date)) {
    throw new HttpError(400, "Salary for this month is locked. Unlock it before regenerating.");
  }
  const { generateDailySalaryInternal } = require("./empAttendance.controller");
  await generateDailySalaryInternal(Number(row.employee_id), row.attendance_date);
  return res.json({ success: true, message: "Daily salary regenerated (Payment Hold edits and holds are kept)" });
});

// exported for tests
exports._internal = { istDate, toUtcSql, istHHMM, totalKm, HttpError };

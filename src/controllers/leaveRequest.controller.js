// Leave request and approval workflow.
//
// Employee (APK, any logged-in user - leave is open to every department):
//   POST  /leave-requests                 { from_date, to_date, reason }
//   GET   /leave-requests/my              ?status=&page=&limit=
//   PATCH /leave-requests/:id/cancel      (own PENDING request)
// Approver (React; Admin / Super Admin pass every check):
//   GET   /leave-requests                 VIEW_LEAVE_REQUEST or APPROVE_LEAVE_REQUEST
//   GET   /leave-requests/:id             the same, or the employee's own request
//   PATCH /leave-requests/:id/approve     APPROVE_LEAVE_REQUEST  { remarks? }
//   PATCH /leave-requests/:id/reject      APPROVE_LEAVE_REQUEST  { reason }  (required)
//
// Attendance: nothing is written to emp_attendance until approval. Approval, day by day:
//   no attendance row        -> a 'leave' row is inserted (today, past or future date)
//   'absent' (00:10 cron)    -> converted to 'leave'
//   already 'leave'          -> linked, nothing changed
//   present / day over       -> skipped (the employee worked that day)
//   Sunday / company holiday -> skipped (already a paid non-working day)
//   locked salary month      -> skipped (processed payroll is never changed)
// The daily salary of every changed date up to today is regenerated right away; dates in
// the future get their salary row from the 00:10 attendance cron on that date.
const db = require("../config/db");
const Leave = require("../models/leaveRequest.model");
const Permission = require("../models/permission.model");
const { isMonthLocked } = require("../models/empPaymentHold.model");
const { notify, clearSubmitted, range } = require("../services/leaveNotify");

const MAX_DAYS_PER_REQUEST = 31; // longest single request (calendar days)
const MAX_BACKDATE_DAYS = 7; // a request may start up to 7 days in the past (e.g. sick leave)
const MAX_FUTURE_DAYS = 180; // ... and end up to about 6 months ahead
const VIEW_CODES = ["VIEW_LEAVE_REQUEST", "APPROVE_LEAVE_REQUEST"];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// today's date in IST as YYYY-MM-DD, independent of the server's time zone
const istToday = () => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
};

const toUtc = (ymd) => {
  if (!DATE_RE.test(String(ymd || ""))) return null;
  const [y, m, d] = ymd.split("-").map(Number);
  const t = Date.UTC(y, m - 1, d);
  const back = new Date(t);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) return null;
  return t;
};
const ymdOf = (t) => new Date(t).toISOString().slice(0, 10);
const DAY_MS = 86400000;
const addDays = (ymd, n) => ymdOf(toUtc(ymd) + n * DAY_MS);
const isSunday = (ymd) => new Date(toUtc(ymd)).getUTCDay() === 0;
const datesBetween = (from, to) => {
  const out = [];
  for (let t = toUtc(from); t <= toUtc(to); t += DAY_MS) out.push(ymdOf(t));
  return out;
};
const listDates = (dates) => dates.map((d) => d.split("-").reverse().join("-")).join(", ");

const bad = (res, status, message, extra = {}) => res.status(status).json({ success: false, message, ...extra });

const canView = async (userId) => {
  const access = await Permission.getUserAccess(userId);
  if (!access || !access.isActive) return false;
  return access.isAdmin || VIEW_CODES.some((c) => access.codes.has(c));
};

// --------------------------------------------------------------- create ----
exports.createLeaveRequest = async (req, res) => {
  const employeeId = Number(req.user && req.user.id);
  const from = String((req.body && req.body.from_date) || "").trim();
  const to = String((req.body && (req.body.to_date || req.body.from_date)) || "").trim();
  const reason = String((req.body && req.body.reason) || "").trim();

  if (!employeeId) return bad(res, 401, "Invalid or expired token");
  const bodyEmp = req.body && req.body.employee_id;
  if (bodyEmp !== undefined && bodyEmp !== null && String(bodyEmp).trim() !== "" && Number(bodyEmp) !== employeeId) {
    return bad(res, 403, "You can apply for leave only for yourself");
  }
  if (toUtc(from) === null || toUtc(to) === null) return bad(res, 400, "Please select valid leave dates");
  if (toUtc(to) < toUtc(from)) return bad(res, 400, "'To' date cannot be before 'From' date");
  const span = (toUtc(to) - toUtc(from)) / DAY_MS + 1;
  if (span > MAX_DAYS_PER_REQUEST) {
    return bad(res, 400, `One leave request can cover at most ${MAX_DAYS_PER_REQUEST} days`);
  }
  const today = istToday();
  if (toUtc(from) < toUtc(addDays(today, -MAX_BACKDATE_DAYS))) {
    return bad(res, 400, `Leave can be applied for at most ${MAX_BACKDATE_DAYS} days back`);
  }
  if (toUtc(to) > toUtc(addDays(today, MAX_FUTURE_DAYS))) {
    return bad(res, 400, `Leave can be applied at most ${MAX_FUTURE_DAYS} days in advance`);
  }
  if (reason.length < 3) return bad(res, 400, "Please enter the reason for your leave");
  if (reason.length > 500) return bad(res, 400, "Reason can be at most 500 characters");

  const conn = await db.getConnection();
  let committed = false;
  try {
    await conn.beginTransaction();
    const employee = await Leave.lockEmployee(conn, employeeId);
    if (!employee || Number(employee.is_active) !== 1) {
      await conn.rollback();
      return bad(res, 403, "Your account is not active. Please contact admin.");
    }

    const overlap = await Leave.findActiveDays(conn, employeeId, from, to);
    if (overlap.length) {
      await conn.rollback();
      return bad(res, 409, `You already have a pending or approved leave request for ${listDates([...new Set(overlap.map((o) => o.leave_date))])}.`, {
        code: "LEAVE_OVERLAP",
      });
    }

    const attendance = await Leave.getAttendanceInRange(conn, employeeId, from, to);
    const worked = attendance.filter((a) => a.status === "present" || a.status === "day_over").map((a) => a.d);
    if (worked.length) {
      await conn.rollback();
      return bad(res, 409, `You have already marked attendance on ${listDates(worked)}. Remove those dates from the request.`, {
        code: "LEAVE_ON_WORKED_DAY",
      });
    }
    const alreadyLeave = attendance.filter((a) => a.status === "leave").map((a) => a.d);
    if (alreadyLeave.length) {
      await conn.rollback();
      return bad(res, 409, `Leave is already recorded on ${listDates(alreadyLeave)}.`, { code: "LEAVE_ALREADY_RECORDED" });
    }

    const holidays = new Map((await Leave.getHolidaysInRange(conn, from, to)).map((h) => [h.d, h.holiday_name]));
    const days = datesBetween(from, to).map((d) => {
      if (isSunday(d)) return { date: d, status: "SKIPPED", skipReason: "Sunday (weekly off)" };
      if (holidays.has(d)) return { date: d, status: "SKIPPED", skipReason: `Company holiday: ${holidays.get(d)}` };
      return { date: d, status: "PENDING" };
    });
    const totalDays = days.filter((d) => d.status === "PENDING").length;
    if (!totalDays) {
      await conn.rollback();
      return bad(res, 400, "The selected dates are all Sundays or company holidays; no leave is needed.");
    }

    const requestId = await Leave.insertRequest(conn, { employeeId, from, to, totalDays, reason });
    await Leave.insertDays(conn, requestId, employeeId, days);

    const approvers = await Leave.getApproverIds(conn, employeeId);
    await notify(conn, approvers, {
      type: "LEAVE_SUBMITTED",
      requestId,
      title: `Leave request from ${employee.name || "an employee"}`,
      message: `${employee.name || "An employee"} applied for leave on ${range(from, to)} (${totalDays} day${totalDays === 1 ? "" : "s"}). Reason: ${reason}`,
    });

    await conn.commit();
    committed = true;
    const created = await Leave.getById(requestId);
    return res.status(201).json({ success: true, message: "Leave request submitted for approval", data: created });
  } catch (err) {
    if (!committed) {
      try { await conn.rollback(); } catch (_) { /* ignore */ }
    }
    console.error("Create leave request error:", err);
    return bad(res, 500, "Could not submit the leave request");
  } finally {
    conn.release();
  }
};

// ----------------------------------------------------------------- reads ----
exports.getMyLeaveRequests = async (req, res) => {
  try {
    const employeeId = Number(req.user.id);
    const status = String(req.query.status || "").toUpperCase() || undefined;
    const out = await Leave.list({ employeeId, status, page: req.query.page, limit: req.query.limit });
    const counts = await Leave.countByStatus({ employeeId });
    return res.json({ success: true, data: { ...out, counts } });
  } catch (err) {
    console.error("My leave requests error:", err);
    return bad(res, 500, "Could not load your leave requests");
  }
};

exports.listLeaveRequests = async (req, res) => {
  try {
    const status = String(req.query.status || "").toUpperCase() || undefined;
    const employeeId = Number(req.query.employee_id) || undefined;
    const from = DATE_RE.test(String(req.query.from_date || "")) ? req.query.from_date : undefined;
    const to = DATE_RE.test(String(req.query.to_date || "")) ? req.query.to_date : undefined;
    const search = String(req.query.search || "").trim() || undefined;
    const out = await Leave.list({ employeeId, status, from, to, search, page: req.query.page, limit: req.query.limit });
    const counts = await Leave.countByStatus();
    return res.json({ success: true, data: { ...out, counts } });
  } catch (err) {
    console.error("List leave requests error:", err);
    return bad(res, 500, "Could not load leave requests");
  }
};

exports.getLeaveRequest = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return bad(res, 400, "Invalid leave request id");
    const row = await Leave.getById(id);
    if (!row) return bad(res, 404, "Leave request not found");
    const me = Number(req.user.id);
    if (Number(row.employee_id) !== me && !(await canView(me))) {
      return bad(res, 403, "You do not have permission to perform this action");
    }
    return res.json({ success: true, data: row });
  } catch (err) {
    console.error("Get leave request error:", err);
    return bad(res, 500, "Could not load the leave request");
  }
};

// -------------------------------------------------------------- decisions ----
exports.approveLeaveRequest = async (req, res) => {
  const id = Number(req.params.id);
  const actorId = Number(req.user.id);
  const remarks = String((req.body && req.body.remarks) || "").trim().slice(0, 500) || null;
  if (!Number.isInteger(id) || id <= 0) return bad(res, 400, "Invalid leave request id");

  const conn = await db.getConnection();
  let committed = false;
  const salaryDates = [];
  let request = null;
  let approved = [];
  let skipped = [];
  try {
    await conn.beginTransaction();
    request = await Leave.getRequestForUpdate(conn, id);
    if (!request) {
      await conn.rollback();
      return bad(res, 404, "Leave request not found");
    }
    if (request.status !== "PENDING") {
      await conn.rollback();
      return bad(res, 409, `This leave request is already ${request.status.toLowerCase()}`);
    }
    if (Number(request.employee_id) === actorId) {
      await conn.rollback();
      return bad(res, 403, "You cannot approve your own leave request");
    }
    const employeeId = Number(request.employee_id);
    await Leave.lockEmployee(conn, employeeId);

    const days = await Leave.getDaysForUpdate(conn, id);
    const attendance = new Map(
      (await Leave.getAttendanceInRange(conn, employeeId, request.from_date, request.to_date, { forUpdate: true })).map((a) => [a.d, a]),
    );
    const holidays = new Map((await Leave.getHolidaysInRange(conn, request.from_date, request.to_date)).map((h) => [h.d, h.holiday_name]));
    const today = istToday();
    const leaveReason = `Leave (request #${id}): ${request.reason}`.slice(0, 255);

    for (const day of days) {
      if (day.day_status !== "PENDING") continue;
      const d = day.leave_date;
      const att = attendance.get(d);
      const skip = async (why) => {
        skipped.push({ date: d, reason: why });
        await Leave.updateDay(conn, day.id, { day_status: "SKIPPED", skip_reason: why.slice(0, 255) });
      };

      if (await isMonthLocked(employeeId, d, conn)) { await skip("Salary month is locked"); continue; }
      if (!att) {
        if (isSunday(d)) { await skip("Sunday (weekly off)"); continue; }
        if (holidays.has(d)) { await skip(`Company holiday: ${holidays.get(d)}`); continue; }
        let attendanceId = null;
        try {
          attendanceId = await Leave.insertLeaveAttendance(conn, employeeId, d, leaveReason);
        } catch (e) {
          if (e && e.code === "ER_DUP_ENTRY") { await skip("Attendance was marked for this day meanwhile"); continue; }
          throw e;
        }
        await Leave.updateDay(conn, day.id, { day_status: "APPROVED", attendance_id: attendanceId, attendance_action: "INSERTED" });
        approved.push(d);
        if (toUtc(d) <= toUtc(today)) salaryDates.push(d);
        continue;
      }
      if (att.status === "absent") {
        const changed = await Leave.convertAbsentToLeave(conn, att.id, leaveReason);
        if (!changed) { await skip("Attendance changed meanwhile"); continue; }
        await Leave.updateDay(conn, day.id, {
          day_status: "APPROVED", attendance_id: att.id, attendance_action: "CONVERTED",
          previous_status: att.status, previous_unit: att.attendance_unit || null,
        });
        approved.push(d);
        if (toUtc(d) <= toUtc(today)) salaryDates.push(d);
        continue;
      }
      if (att.status === "leave") {
        await Leave.updateDay(conn, day.id, { day_status: "APPROVED", attendance_id: att.id, attendance_action: "LINKED" });
        approved.push(d);
        continue;
      }
      if (att.status === "present" || att.status === "day_over") { await skip("Employee attended on this day"); continue; }
      await skip(`Already marked as ${att.status === "week_off" ? "weekly off" : att.status}`);
    }

    await Leave.decideRequest(conn, id, { status: "APPROVED", decidedBy: actorId, remarks });
    await clearSubmitted(conn, id);

    const [[actor]] = await conn.query(`SELECT name FROM users WHERE id = ?`, [actorId]);
    const skippedNote = skipped.length ? ` ${skipped.length} day(s) not counted as leave: ${skipped.map((s) => `${s.date.split("-").reverse().join("-")} (${s.reason})`).join("; ")}.` : "";
    await notify(conn, [employeeId], {
      type: "LEAVE_APPROVED",
      requestId: id,
      title: "Leave approved",
      message: `Your leave for ${range(request.from_date, request.to_date)} was approved by ${(actor && actor.name) || "your approver"}.${remarks ? ` Remarks: ${remarks}` : ""}${skippedNote}`,
    });

    await conn.commit();
    committed = true;
  } catch (err) {
    if (!committed) {
      try { await conn.rollback(); } catch (_) { /* ignore */ }
    }
    console.error("Approve leave request error:", err);
    return bad(res, 500, "Could not approve the leave request");
  } finally {
    conn.release();
  }

  // daily salary of the changed dates up to today (future dates: 00:10 attendance cron)
  const salaryErrors = [];
  if (salaryDates.length) {
    const { generateDailySalaryInternal } = require("./empAttendance.controller");
    for (const d of salaryDates) {
      try {
        await generateDailySalaryInternal(Number(request.employee_id), d);
      } catch (e) {
        console.error("Leave salary regeneration failed:", request.employee_id, d, e.message);
        salaryErrors.push(d);
      }
    }
  }

  return res.json({
    success: true,
    message: skipped.length
      ? `Leave approved. ${approved.length} day(s) recorded as leave, ${skipped.length} day(s) skipped.`
      : `Leave approved. ${approved.length} day(s) recorded as leave.`,
    data: {
      request: await Leave.getById(id),
      approved_dates: approved,
      skipped,
      salary_regenerated_dates: salaryDates.filter((d) => !salaryErrors.includes(d)),
    },
  });
};

exports.rejectLeaveRequest = async (req, res) => {
  const id = Number(req.params.id);
  const actorId = Number(req.user.id);
  const reason = String((req.body && (req.body.reason || req.body.remarks)) || "").trim();
  if (!Number.isInteger(id) || id <= 0) return bad(res, 400, "Invalid leave request id");
  if (reason.length < 3) return bad(res, 400, "Please enter the reason for rejecting the leave");
  if (reason.length > 500) return bad(res, 400, "Reason can be at most 500 characters");

  const conn = await db.getConnection();
  let committed = false;
  try {
    await conn.beginTransaction();
    const request = await Leave.getRequestForUpdate(conn, id);
    if (!request) {
      await conn.rollback();
      return bad(res, 404, "Leave request not found");
    }
    if (request.status !== "PENDING") {
      await conn.rollback();
      return bad(res, 409, `This leave request is already ${request.status.toLowerCase()}`);
    }
    if (Number(request.employee_id) === actorId) {
      await conn.rollback();
      return bad(res, 403, "You cannot reject your own leave request");
    }
    await Leave.decideRequest(conn, id, { status: "REJECTED", decidedBy: actorId, remarks: reason });
    await Leave.setDaysStatus(conn, id, "PENDING", "REJECTED");
    await clearSubmitted(conn, id);
    const [[actor]] = await conn.query(`SELECT name FROM users WHERE id = ?`, [actorId]);
    await notify(conn, [request.employee_id], {
      type: "LEAVE_REJECTED",
      requestId: id,
      title: "Leave rejected",
      message: `Your leave for ${range(request.from_date, request.to_date)} was rejected by ${(actor && actor.name) || "your approver"}. Reason: ${reason}`,
    });
    await conn.commit();
    committed = true;
  } catch (err) {
    if (!committed) {
      try { await conn.rollback(); } catch (_) { /* ignore */ }
    }
    console.error("Reject leave request error:", err);
    return bad(res, 500, "Could not reject the leave request");
  } finally {
    conn.release();
  }
  return res.json({ success: true, message: "Leave request rejected", data: await Leave.getById(id) });
};

exports.cancelLeaveRequest = async (req, res) => {
  const id = Number(req.params.id);
  const me = Number(req.user.id);
  if (!Number.isInteger(id) || id <= 0) return bad(res, 400, "Invalid leave request id");

  const conn = await db.getConnection();
  let committed = false;
  try {
    await conn.beginTransaction();
    const request = await Leave.getRequestForUpdate(conn, id);
    if (!request || Number(request.employee_id) !== me) {
      await conn.rollback();
      return bad(res, 404, "Leave request not found");
    }
    if (request.status !== "PENDING") {
      await conn.rollback();
      return bad(res, 409, `Only a pending request can be cancelled (this one is ${request.status.toLowerCase()})`);
    }
    await Leave.cancelRequest(conn, id);
    await Leave.setDaysStatus(conn, id, "PENDING", "CANCELLED");
    await clearSubmitted(conn, id);
    await conn.commit();
    committed = true;
  } catch (err) {
    if (!committed) {
      try { await conn.rollback(); } catch (_) { /* ignore */ }
    }
    console.error("Cancel leave request error:", err);
    return bad(res, 500, "Could not cancel the leave request");
  } finally {
    conn.release();
  }
  return res.json({ success: true, message: "Leave request cancelled", data: await Leave.getById(id) });
};

// exported for tests
exports._internals = { istToday, datesBetween, isSunday, addDays, toUtc };

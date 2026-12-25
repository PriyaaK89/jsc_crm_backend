// controllers/holidayAttendance.controller.js — NEW (Package X, Dec 2026)
// Holiday attendance permission. On a declared company holiday (any day in the Holiday Calendar,
// a Sunday festival included - CHANGED 25 Dec) attendance is marked only after the employee's
// request for that date is APPROVED. A normal Sunday (no row in company_holidays) is unaffected.
//
// Employee (APK; any logged-in user):
//   GET   /holiday-attendance/holidays            upcoming declared holidays + my request on each
//   POST  /holiday-attendance-requests            { holiday_date, reason }
//   GET   /holiday-attendance-requests/my
//   PATCH /holiday-attendance-requests/:id/cancel (own PENDING request)
// Approver (CRM and APK). Admin / Super Admin pass every check:
//   GET   /holiday-attendance-requests/access     { can_view, can_approve, installed }
//   GET   /holiday-attendance-requests            VIEW_HOLIDAY_ATTENDANCE or APPROVE_HOLIDAY_ATTENDANCE
//   GET   /holiday-attendance-requests/:id        the same, or the employee's own request
//   PATCH /holiday-attendance-requests/:id/approve   APPROVE_HOLIDAY_ATTENDANCE  { remarks? }
//   PATCH /holiday-attendance-requests/:id/reject    APPROVE_HOLIDAY_ATTENDANCE  { reason } (required)
//
// Notifications (beat_notifications, category HOL, the same bell the CRM and APK already read):
//   HOL_ATT_SUBMITTED  -> approvers (to decide)
//   HOL_ATT_INFO       -> the employee's reporting manager, for information only (he decides only
//                         when he also holds APPROVE_HOLIDAY_ATTENDANCE; then he gets SUBMITTED instead)
//   HOL_ATT_APPROVED / HOL_ATT_REJECTED -> the employee
// Approval writes no attendance: it only allows the employee to mark attendance on that date.
const db = require("../config/db");
const HA = require("../models/holidayAttendance.model");
const Permission = require("../models/permission.model");
const { notify } = require("../services/leaveNotify");

const VIEW_CODES = ["VIEW_HOLIDAY_ATTENDANCE", "APPROVE_HOLIDAY_ATTENDANCE"];
const APPROVE_CODE = "APPROVE_HOLIDAY_ATTENDANCE";
const MAX_FUTURE_DAYS = 180;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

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
const addDays = (ymd, n) => new Date(toUtc(ymd) + n * 86400000).toISOString().slice(0, 10);
const fmt = (ymd) => String(ymd || "").split("-").reverse().join("-");

const bad = (res, status, message, extra = {}) => res.status(status).json({ success: false, message, ...extra });
const notInstalled = (res) =>
  bad(res, 409, "Holiday attendance requests are not installed yet. Please run SQL X1 first.", { code: "NOT_INSTALLED" });

const accessOf = async (userId) => {
  const access = await Permission.getUserAccess(userId);
  if (!access || !access.isActive) return { canView: false, canApprove: false };
  const canApprove = !!access.isAdmin || access.codes.has(APPROVE_CODE);
  const canView = canApprove || VIEW_CODES.some((c) => access.codes.has(c));
  return { canView, canApprove };
};

// --------------------------------------------------------------- employee ----
exports.listHolidays = async (req, res) => {
  try {
    const me = Number(req.user.id);
    const today = istToday();
    const holidays = await HA.listWorkdayHolidays(today, addDays(today, MAX_FUTURE_DAYS));
    const installed = await HA.installed();
    const mine = installed ? await HA.listMine(me, { limit: 200 }) : [];
    const byDate = new Map();
    for (const r of mine) if (!byDate.has(r.holiday_date)) byDate.set(r.holiday_date, r);
    return res.json({
      success: true,
      data: {
        installed,
        today,
        items: holidays.map((h) => {
          const r = byDate.get(h.d);
          return {
            holiday_id: h.id,
            holiday_date: h.d,
            holiday_name: h.holiday_name,
            request: r ? { id: r.id, status: r.status, reason: r.reason, decision_remark: r.decision_remark } : null,
          };
        }),
      },
    });
  } catch (err) {
    console.error("Holiday attendance holidays error:", err);
    return bad(res, 500, "Could not load holidays");
  }
};

exports.createRequest = async (req, res) => {
  if (!(await HA.installed())) return notInstalled(res);
  const me = Number(req.user.id);
  const date = String(req.body.holiday_date || "").trim();
  const reason = String(req.body.reason || "").trim().slice(0, 500);
  if (!toUtc(date)) return bad(res, 400, "Select the holiday date");
  if (reason.length < 3) return bad(res, 400, "Please write why you need to work on the holiday");
  const today = istToday();
  if (date < today) return bad(res, 400, "This holiday has already passed", { code: "HOLIDAY_PASSED" });
  if (date > addDays(today, MAX_FUTURE_DAYS)) return bad(res, 400, "You can request up to 6 months ahead");
  // CHANGED (25 Dec): a festival declared on a Sunday needs the same permission (a normal Sunday is
  // not in the Holiday Calendar, so the "not a declared holiday" check below refuses it)

  const conn = await db.getConnection();
  let committed = false;
  try {
    await conn.beginTransaction();
    const holiday = await HA.getHoliday(date, conn);
    if (!holiday) {
      await conn.rollback();
      return bad(res, 400, `${fmt(date)} is not a declared company holiday`, { code: "NOT_A_HOLIDAY" });
    }
    const live = await HA.findLive(me, date, conn);
    if (live) {
      await conn.rollback();
      return bad(res, 409, live.status === "APPROVED"
        ? `Your request for ${fmt(date)} is already approved`
        : `You already have a pending request for ${fmt(date)}`, { code: "ALREADY_REQUESTED", request_id: live.id });
    }
    const employee = await HA.getEmployee(me, conn);
    const id = await HA.insertRequest(conn, { employeeId: me, holidayDate: date, holidayName: holiday.holiday_name, reason });

    const who = (employee && employee.name) || "An employee";
    const approvers = await HA.getApproverIds(conn, me);
    await notify(conn, approvers, {
      type: "HOL_ATT_SUBMITTED",
      requestId: id,
      title: `Holiday attendance request from ${who}`,
      message: `${who} asks to work on ${fmt(date)} (${holiday.holiday_name}). Reason: ${reason}`,
    });
    // the reporting manager is informed; he only decides if he is also an approver
    const managerId = employee && employee.reporting_under ? Number(employee.reporting_under) : null;
    if (managerId && Number(employee.manager_active) === 1 && !approvers.includes(managerId)) {
      await notify(conn, [managerId], {
        type: "HOL_ATT_INFO",
        requestId: id,
        title: `For information: ${who} asked to work on a holiday`,
        message: `${who} asked to work on ${fmt(date)} (${holiday.holiday_name}). HR will approve or reject it. Reason: ${reason}`,
      });
    }
    await conn.commit();
    committed = true;
    return res.status(201).json({ success: true, message: "Request sent for approval", data: await HA.getById(id) });
  } catch (err) {
    if (!committed) await conn.rollback().catch(() => {});
    if (err && err.code === "ER_DUP_ENTRY") {
      return bad(res, 409, `You already have a request for ${fmt(date)}`, { code: "ALREADY_REQUESTED" });
    }
    console.error("Create holiday attendance request error:", err);
    return bad(res, 500, "Could not submit the request");
  } finally {
    conn.release();
  }
};

exports.myRequests = async (req, res) => {
  try {
    if (!(await HA.installed())) return res.json({ success: true, data: { installed: false, items: [] } });
    const rows = await HA.listMine(Number(req.user.id), { limit: 100 });
    return res.json({ success: true, data: { installed: true, items: rows } });
  } catch (err) {
    console.error("My holiday attendance requests error:", err);
    return bad(res, 500, "Could not load your requests");
  }
};

exports.cancelRequest = async (req, res) => {
  if (!(await HA.installed())) return notInstalled(res);
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return bad(res, 400, "Invalid request id");
  const me = Number(req.user.id);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const n = await HA.cancel(conn, id, me);
    if (!n) {
      await conn.rollback();
      return bad(res, 409, "Only your own pending request can be cancelled");
    }
    await clearSubmitted(conn, id);
    await conn.commit();
    return res.json({ success: true, message: "Request cancelled", data: await HA.getById(id) });
  } catch (err) {
    await conn.rollback().catch(() => {});
    console.error("Cancel holiday attendance request error:", err);
    return bad(res, 500, "Could not cancel the request");
  } finally {
    conn.release();
  }
};

// --------------------------------------------------------------- approver ----
exports.access = async (req, res) => {
  try {
    const a = await accessOf(Number(req.user.id));
    const installed = await HA.installed();
    return res.json({
      success: true,
      data: {
        installed,
        can_view: a.canView,
        can_approve: a.canApprove,
        pending: installed && a.canView ? await HA.countPending() : 0,
      },
    });
  } catch (err) {
    console.error("Holiday attendance access error:", err);
    return bad(res, 500, "Could not load access");
  }
};

exports.listRequests = async (req, res) => {
  try {
    if (!(await HA.installed())) return notInstalled(res);
    const a = await accessOf(Number(req.user.id));
    if (!a.canView) return bad(res, 403, "You do not have permission to perform this action");
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
    const status = String(req.query.status || "").trim().toUpperCase();
    const search = String(req.query.search || "").trim().slice(0, 100);
    const out = await HA.list({ status, search, page, limit });
    return res.json({
      success: true,
      data: { items: out.rows, total: out.total, page, limit, can_approve: a.canApprove },
    });
  } catch (err) {
    console.error("List holiday attendance requests error:", err);
    return bad(res, 500, "Could not load the requests");
  }
};

exports.getRequest = async (req, res) => {
  try {
    if (!(await HA.installed())) return notInstalled(res);
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return bad(res, 400, "Invalid request id");
    const row = await HA.getById(id);
    if (!row) return bad(res, 404, "Request not found");
    const me = Number(req.user.id);
    const a = await accessOf(me);
    if (Number(row.employee_id) !== me && !a.canView) return bad(res, 403, "You do not have permission to perform this action");
    return res.json({ success: true, data: { ...row, can_approve: a.canApprove && Number(row.employee_id) !== me } });
  } catch (err) {
    console.error("Get holiday attendance request error:", err);
    return bad(res, 500, "Could not load the request");
  }
};

// the "please decide" notifications are done once the request is decided / cancelled
const clearSubmitted = async (conn, requestId) => {
  await conn.query(
    `UPDATE beat_notifications SET is_read = 1, read_at = NOW()
      WHERE ref_id = ? AND plan_id IS NULL AND type = 'HOL_ATT_SUBMITTED' AND is_read = 0`,
    [requestId],
  );
};

const decideRequest = (status) => async (req, res) => {
  if (!(await HA.installed())) return notInstalled(res);
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return bad(res, 400, "Invalid request id");
  const me = Number(req.user.id);
  const remark = String((status === "REJECTED" ? req.body.reason : req.body.remarks) || "").trim().slice(0, 500);
  if (status === "REJECTED" && remark.length < 3) return bad(res, 400, "Please write the reason for rejecting");

  const a = await accessOf(me);
  if (!a.canApprove) return bad(res, 403, "You do not have permission to perform this action");

  const conn = await db.getConnection();
  let committed = false;
  try {
    await conn.beginTransaction();
    const row = await HA.getById(id, conn);
    if (!row) {
      await conn.rollback();
      return bad(res, 404, "Request not found");
    }
    if (Number(row.employee_id) === me) {
      await conn.rollback();
      return bad(res, 403, "You cannot decide your own request", { code: "OWN_REQUEST" });
    }
    if (row.status !== "PENDING") {
      await conn.rollback();
      return bad(res, 409, `This request is already ${row.status.toLowerCase()}`, { code: "ALREADY_DECIDED" });
    }
    if (status === "APPROVED" && row.holiday_date < istToday()) {
      await conn.rollback();
      return bad(res, 409, "This holiday has already passed", { code: "HOLIDAY_PASSED" });
    }
    const n = await HA.decide(conn, id, { status, decidedBy: me, remark });
    if (!n) {
      await conn.rollback();
      return bad(res, 409, "This request was changed by someone else. Please refresh.", { code: "ALREADY_DECIDED" });
    }
    await clearSubmitted(conn, id);
    await notify(conn, [row.employee_id], {
      type: status === "APPROVED" ? "HOL_ATT_APPROVED" : "HOL_ATT_REJECTED",
      requestId: id,
      title: status === "APPROVED"
        ? `You may work on ${fmt(row.holiday_date)}`
        : `Holiday attendance not approved for ${fmt(row.holiday_date)}`,
      message: status === "APPROVED"
        ? `Your request to work on ${fmt(row.holiday_date)} (${row.holiday_name}) is approved. You can mark attendance that day.${remark ? ` Note: ${remark}` : ""}`
        : `Your request to work on ${fmt(row.holiday_date)} (${row.holiday_name}) was rejected. Reason: ${remark}`,
    });
    await conn.commit();
    committed = true;
    return res.json({
      success: true,
      message: status === "APPROVED" ? "Request approved" : "Request rejected",
      data: await HA.getById(id),
    });
  } catch (err) {
    if (!committed) await conn.rollback().catch(() => {});
    console.error("Decide holiday attendance request error:", err);
    return bad(res, 500, "Could not save the decision");
  } finally {
    conn.release();
  }
};

exports.approveRequest = decideRequest("APPROVED");
exports.rejectRequest = decideRequest("REJECTED");

// --------------------------------------------------------------- attendance check ----
// Used by markAttendance (status "present"). null = allowed; otherwise the refusal to send.
exports.holidayAttendanceBlock = async (employeeId) => {
  try {
    if (!(await HA.installed())) return null; // before SQL X1: exactly as before
    const today = istToday();
    // CHANGED (25 Dec): a Sunday declared in the Holiday Calendar is checked too; a normal Sunday
    // has no holiday row, so getHoliday() returns null and nothing changes
    const holiday = await HA.getHoliday(today);
    if (!holiday) return null;
    if (await HA.hasApproved(employeeId, today)) return null;
    const live = await HA.findLive(employeeId, today);
    return {
      status: 403,
      body: {
        success: false,
        code: "HOLIDAY_PERMISSION_REQUIRED",
        message: live
          ? `Today is a company holiday (${holiday.holiday_name}). Your request to work today is waiting for approval.`
          : `Today is a company holiday (${holiday.holiday_name}). Please request permission to work today first.`,
        holiday_date: today,
        holiday_name: holiday.holiday_name,
        request_status: live ? live.status : null,
      },
    };
  } catch (err) {
    console.error("Holiday attendance check error:", err);
    return null; // a failed check never blocks attendance
  }
};

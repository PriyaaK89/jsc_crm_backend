// NEW — Distributor Agreement request & approval workflow.
//
//   POST  /distributor-agreement-requests                        employee submits (APK)
//   GET   /distributor-agreement-requests/my                     my onboarded distributors + status (APK)
//   GET   /distributor-agreement-requests/distributor/:id        status + history of one distributor
//   GET   /distributor-agreement-requests                        approvers: list (React)
//   GET   /distributor-agreement-requests/:id                    one request + history
//   PATCH /distributor-agreement-requests/:id/approve            approvers { remarks? }
//   PATCH /distributor-agreement-requests/:id/reject             approvers { reason }  (required)
//   GET   /approved-distributors                                 finally approved only (React)
//
// Approvers: Admin, Super Admin, or APPROVE_DISTRIBUTOR_AGREEMENT (one approval stage,
// like leave requests). Notifications use the existing bell table (beat_notifications,
// types AGR_SUBMITTED / AGR_APPROVED / AGR_REJECTED). Every rule is checked here, so the
// APIs cannot be used to skip the workflow.
const db = require("../config/db");
const Permission = require("../models/permission.model");
const Agr = require("../models/agreementRequest.model");
const { notify } = require("../services/leaveNotify");
const { acquireNamedLock } = require("../utils/namedLock");

const APPROVE = "APPROVE_DISTRIBUTOR_AGREEMENT";
const VIEW_CODES = [APPROVE, "VIEW_DISTRIBUTOR_AGREEMENT", "VIEW_DISTRIBUTOR"];

const bad = (res, status, message, extra = {}) => res.status(status).json({ success: false, message, ...extra });
const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const clean = (v, max) => {
  const s = String(v ?? "").trim();
  return s.length > max ? s.slice(0, max) : s;
};

const accessOf = async (userId) => {
  const a = await Permission.getUserAccess(userId);
  return a && a.isActive ? a : null;
};
const canApprove = (a) => !!a && (a.isAdmin || a.codes.has(APPROVE));
const canViewAll = (a) => !!a && (a.isAdmin || VIEW_CODES.some((c) => a.codes.has(c)));
const canRequestFor = (a, userId, distributor) =>
  !!a && (Number(distributor.created_by) === Number(userId) || a.isAdmin || a.codes.has("UPDATE_DISTRIBUTOR"));

const shape = (r) =>
  r && {
    id: r.id,
    distributor_id: r.distributor_id,
    status: r.status,
    request_remarks: r.request_remarks || "",
    decision_remarks: r.decision_remarks || "",
    requested_by: r.requested_by,
    requested_by_name: r.requested_by_name || "",
    requested_at: r.created_at,
    decided_by: r.decided_by || null,
    decided_by_name: r.decided_by_name || "",
    decided_at: r.decided_at || null,
    agreement_generated_at: r.agreement_generated_at || null,
    distributor: r.firm_name !== undefined
      ? {
          id: r.distributor_id,
          firm_name: r.firm_name || "",
          customer_name: r.customer_name || "",
          contact_number: r.contact_number || "",
          gst_number: r.gst_number || "",
          firm_type: r.firm_type || "",
          district: r.district || "",
          state: r.state || "",
          onboarded_by_name: r.onboarded_by_name || "",
        }
      : undefined,
  };

const firmLabel = (d) => d.firm_name || d.customer_name || `Distributor #${d.id}`;

// ------------------------------------------------------------- submit ----
exports.submitRequest = async (req, res) => {
  const userId = Number(req.user.id);
  const distributorId = toId(req.body && req.body.distributor_id);
  if (!distributorId) return bad(res, 400, "Invalid distributor");
  const remarks = clean(req.body && req.body.remarks, 500);

  const access = await accessOf(userId);
  if (!access) return bad(res, 403, "Your account is not active. Please contact admin.");

  let release = null;
  const conn = await db.getConnection();
  try {
    // one submission per distributor at a time
    release = await acquireNamedLock(`agr_req_${distributorId}`, 10);
    await conn.beginTransaction();

    const distributor = await Agr.getDistributor(conn, distributorId);
    if (!distributor) {
      await conn.rollback();
      return bad(res, 404, "Distributor not found");
    }
    if (!canRequestFor(access, userId, distributor)) {
      await conn.rollback();
      return bad(res, 403, "You can submit an agreement request only for a distributor you onboarded", {
        code: "NOT_YOUR_DISTRIBUTOR",
      });
    }
    const active = await Agr.findActiveRequest(conn, distributorId, { forUpdate: true });
    if (active) {
      await conn.rollback();
      return bad(
        res,
        409,
        active.status === "APPROVED"
          ? "The agreement request of this distributor is already approved."
          : "An agreement request for this distributor is already pending approval.",
        { code: active.status === "APPROVED" ? "ALREADY_APPROVED" : "ALREADY_PENDING", request_id: active.id },
      );
    }
    const latest = await Agr.getLatestRequest(conn, distributorId);
    const requestId = await Agr.insertRequest(conn, { distributorId, requestedBy: userId, remarks });
    await Agr.addHistory(conn, {
      requestId,
      distributorId,
      action: latest && latest.status === "REJECTED" ? "RESUBMITTED" : "SUBMITTED",
      actionBy: userId,
      remarks,
    });
    const approvers = await Agr.getApproverIds(conn, userId);
    await notify(conn, approvers, {
      type: "AGR_SUBMITTED",
      title: "Distributor agreement request",
      message: `${req.user.name || "An employee"} requested approval of the agreement for ${firmLabel(distributor)}.`,
      requestId,
    });
    await conn.commit();
    const row = await Agr.getRequestById(requestId);
    return res.status(201).json({ success: true, message: "Agreement request submitted for approval", data: shape(row) });
  } catch (err) {
    try {
      await conn.rollback();
    } catch (_) {}
    if (err && err.code === "LOCK_BUSY") return bad(res, 429, "This request is already being submitted. Please wait.");
    if (err && (err.code === "ER_DUP_ENTRY" || err.errno === 1062)) {
      return bad(res, 409, "An agreement request for this distributor is already pending or approved.", { code: "ALREADY_PENDING" });
    }
    console.error("submit agreement request error:", err);
    return bad(res, 500, "Could not submit the agreement request");
  } finally {
    conn.release();
    if (release) await release();
  }
};

// ------------------------------------------------------- employee views ----
exports.getMyDistributors = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);
    const result = await Agr.listMyDistributors(req.user.id, { page, limit });
    return res.json({
      success: true,
      data: {
        items: result.rows.map((r) => ({
          distributor_id: r.distributor_id,
          firm_name: r.firm_name || "",
          customer_name: r.customer_name || "",
          contact_number: r.contact_number || "",
          gst_number: r.gst_number || "",
          firm_type: r.firm_type || "",
          request_id: r.request_id || null,
          status: r.status || "NOT_REQUESTED",
          requested_at: r.requested_at || null,
          decided_at: r.decided_at || null,
          decision_remarks: r.decision_remarks || "",
          can_request: !r.status || r.status === "REJECTED",
        })),
        pagination: { page, limit, total: result.total, total_pages: Math.ceil(result.total / limit) },
      },
    });
  } catch (err) {
    console.error("my agreement distributors error:", err);
    return bad(res, 500, "Could not load your distributors");
  }
};

exports.getDistributorStatus = async (req, res) => {
  try {
    const distributorId = toId(req.params.distributorId);
    if (!distributorId) return bad(res, 400, "Invalid distributor");
    const userId = Number(req.user.id);
    const access = await accessOf(userId);
    const distributor = await Agr.getDistributor(db, distributorId);
    if (!distributor) return bad(res, 404, "Distributor not found");
    if (!canViewAll(access) && !canRequestFor(access, userId, distributor)) {
      return bad(res, 403, "You cannot view this distributor's agreement status");
    }
    const latest = await Agr.getLatestRequest(db, distributorId);
    const history = await Agr.getHistory(db, { distributorId });
    return res.json({
      success: true,
      data: {
        distributor_id: distributorId,
        firm_name: firmLabel(distributor),
        status: latest ? latest.status : "NOT_REQUESTED",
        can_request: !latest || latest.status === "REJECTED",
        can_generate_agreement: !!latest && latest.status === "APPROVED",
        request: shape(latest),
        history,
      },
    });
  } catch (err) {
    console.error("agreement status error:", err);
    return bad(res, 500, "Could not load the agreement status");
  }
};

// ------------------------------------------------------------ approvers ----
exports.listRequests = async (req, res) => {
  try {
    const access = await accessOf(req.user.id);
    if (!canViewAll(access)) return bad(res, 403, "You do not have permission to view agreement requests");
    const status = String(req.query.status || "").toUpperCase();
    const result = await Agr.listRequests({
      status,
      search: clean(req.query.search, 100),
      page: req.query.page,
      limit: req.query.limit,
    });
    return res.json({
      success: true,
      data: {
        items: result.rows.map(shape),
        counts: result.counts,
        can_approve: canApprove(access),
        pagination: {
          page: result.page,
          limit: result.limit,
          total: result.total,
          total_pages: Math.ceil(result.total / result.limit),
        },
      },
    });
  } catch (err) {
    console.error("list agreement requests error:", err);
    return bad(res, 500, "Could not load agreement requests");
  }
};

exports.getRequest = async (req, res) => {
  try {
    const id = toId(req.params.id);
    if (!id) return bad(res, 400, "Invalid request");
    const userId = Number(req.user.id);
    const access = await accessOf(userId);
    const row = await Agr.getRequestById(id);
    if (!row) return bad(res, 404, "Request not found");
    const own = Number(row.requested_by) === userId || Number(row.distributor_created_by) === userId;
    if (!own && !canViewAll(access)) return bad(res, 403, "You cannot view this request");
    const history = await Agr.getHistory(db, { requestId: id });
    return res.json({ success: true, data: { ...shape(row), history, can_approve: canApprove(access) } });
  } catch (err) {
    console.error("get agreement request error:", err);
    return bad(res, 500, "Could not load the request");
  }
};

const decide = (approve) => async (req, res) => {
  const id = toId(req.params.id);
  if (!id) return bad(res, 400, "Invalid request");
  const userId = Number(req.user.id);
  const remarks = clean(req.body && (approve ? req.body.remarks : req.body.reason || req.body.remarks), 500);
  if (!approve && remarks.length < 3) return bad(res, 400, "Please enter the reason for rejection");

  const access = await accessOf(userId);
  if (!canApprove(access)) return bad(res, 403, "You do not have permission to approve agreement requests");

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const r = await Agr.getRequestForUpdate(conn, id);
    if (!r) {
      await conn.rollback();
      return bad(res, 404, "Request not found");
    }
    if (r.status !== "PENDING") {
      await conn.rollback();
      return bad(res, 409, `This request is already ${r.status.toLowerCase()}`, { code: "ALREADY_DECIDED" });
    }
    if (Number(r.requested_by) === userId && !access.isAdmin) {
      await conn.rollback();
      return bad(res, 403, "You cannot approve or reject your own agreement request", { code: "OWN_REQUEST" });
    }
    const status = approve ? "APPROVED" : "REJECTED";
    await Agr.decide(conn, id, { status, decidedBy: userId, remarks });
    await Agr.addHistory(conn, {
      requestId: id,
      distributorId: r.distributor_id,
      action: status,
      actionBy: userId,
      remarks,
    });
    await Agr.clearSubmittedNotifications(conn, id);
    const distributor = await Agr.getDistributor(conn, r.distributor_id);
    await notify(conn, [r.requested_by], {
      type: approve ? "AGR_APPROVED" : "AGR_REJECTED",
      title: approve ? "Agreement request approved" : "Agreement request rejected",
      message: approve
        ? `The agreement request for ${firmLabel(distributor || { id: r.distributor_id })} was approved by ${req.user.name || "the approver"}. The agreement letter can now be generated.`
        : `The agreement request for ${firmLabel(distributor || { id: r.distributor_id })} was rejected by ${req.user.name || "the approver"}. Reason: ${remarks}`,
      requestId: id,
    });
    await conn.commit();
    const row = await Agr.getRequestById(id);
    return res.json({
      success: true,
      message: approve ? "Agreement request approved" : "Agreement request rejected",
      data: shape(row),
    });
  } catch (err) {
    try {
      await conn.rollback();
    } catch (_) {}
    console.error("decide agreement request error:", err);
    return bad(res, 500, "Could not save the decision");
  } finally {
    conn.release();
  }
};

exports.approveRequest = decide(true);
exports.rejectRequest = decide(false);

exports.listApprovedDistributors = async (req, res) => {
  try {
    const access = await accessOf(req.user.id);
    if (!canViewAll(access)) return bad(res, 403, "You do not have permission to view approved distributors");
    const result = await Agr.listRequests({
      approvedOnly: true,
      search: clean(req.query.search, 100),
      page: req.query.page,
      limit: req.query.limit,
    });
    return res.json({
      success: true,
      data: {
        items: result.rows.map((r) => ({ ...shape(r), can_generate_agreement: true })),
        pagination: {
          page: result.page,
          limit: result.limit,
          total: result.total,
          total_pages: Math.ceil(result.total / result.limit),
        },
      },
    });
  } catch (err) {
    console.error("approved distributors error:", err);
    return bad(res, 500, "Could not load approved distributors");
  }
};

// ---------------------------------------------- generation guard (middleware) ----
// Used before /upload-agreement and /distributor/send-esign: the distributor must have a
// finally approved agreement request. distributor_id comes from the body (after multer).
exports.requireApprovedAgreement = async (req, res, next) => {
  try {
    const distributorId = toId((req.body && req.body.distributor_id) || req.params.distributor_id);
    if (!distributorId) return bad(res, 400, "distributor_id required");
    const approvedId = await Agr.isAgreementApproved(db, distributorId);
    if (!approvedId) {
      return bad(res, 403, "The agreement letter can be generated only after the distributor's agreement request is approved.", {
        code: "AGREEMENT_NOT_APPROVED",
      });
    }
    req.agreementRequestId = approvedId;
    return next();
  } catch (err) {
    console.error("agreement approval check error:", err);
    return bad(res, 500, "Could not check the agreement approval");
  }
};

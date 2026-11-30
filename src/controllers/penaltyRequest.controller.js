// NEW (crm11) — Penalty Requests: Report -> Employee response -> Independent review.
//
// Who can do what (checked here on every call, whatever the app shows):
//   raise            Admin / Super Admin, or the existing permission `penalty_send`
//   see a request    the employee concerned, the person who raised it, the assigned
//                    reviewer, Admin / Super Admin
//   respond          the employee concerned, once, while PENDING_RESPONSE
//   decide           the assigned reviewer (PENALTY_REVIEW holder or Admin), never the
//                    employee or the person who raised it; after the response, or once the
//                    response window (PENALTY_RESPONSE_DAYS, default 3) has passed
//   assign reviewer  Admin / Super Admin
//   withdraw         the person who raised it, or Admin, while open
//   WhatsApp text    the person who raised it, or Admin (phone never sent to anyone else)
// An approved request records a decision only: no salary deduction is created.
const db = require("../config/db");
const Permission = require("../models/permission.model");
const M = require("../models/penaltyRequest.model");
const R = require("../services/penaltyRules");
const { notify } = require("../services/leaveNotify");
const { uploadFileToMinio, getPresignedUrl } = require("../utils/fileUpload");

const { STATUS, OPEN_STATUSES, STATUS_LABEL, ACTIONS, PenaltyError } = R;

// ------------------------------------------------------------------ helpers
const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e instanceof PenaltyError) {
      return res.status(e.status).json({ success: false, message: e.message, code: e.code || undefined, ...(e.extra || {}) });
    }
    console.error("penalty request error:", e);
    return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
  }
};
const ok = (res, data, message = "OK", status = 200) => res.status(status).json({ success: true, message, data });

const txn = async (fn) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) {
    try {
      await conn.rollback();
    } catch (_) {
      /* ignore */
    }
    throw e;
  } finally {
    conn.release();
  }
};

const accessOf = async (req) => {
  const access = await Permission.getUserAccess(req.user.id);
  if (!access || !access.isActive) throw new PenaltyError(403, "Your account is not active. Please contact admin.");
  return {
    id: Number(access.id),
    isAdmin: !!access.isAdmin,
    canRaise: !!access.isAdmin || access.codes.has(R.RAISE_PERMISSION),
    canReview: !!access.isAdmin || access.codes.has(R.REVIEW_PERMISSION),
  };
};

const idOf = (v, what = "request") => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new PenaltyError(400, `Invalid ${what}`);
  return n;
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (s) => {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
const todayYmd = async () => {
  const [[r]] = await db.query(`SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS d`);
  return r.d;
};
const clean = (v) => (v === null || v === undefined ? "" : String(v).trim());

// file signature check (the extension and MIME type alone can be faked)
const looksLike = (buf, ext) => {
  if (!buf || buf.length < 4) return false;
  const hex = buf.subarray(0, 12).toString("hex");
  if (ext === "pdf") return buf.subarray(0, 4).toString("latin1") === "%PDF";
  if (ext === "jpg" || ext === "jpeg") return hex.startsWith("ffd8ff");
  if (ext === "png") return hex.startsWith("89504e47");
  if (ext === "webp") return buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP";
  return false;
};

const checkEvidence = (files) => {
  if (files.length > R.EVIDENCE_MAX_FILES) {
    throw new PenaltyError(400, `At most ${R.EVIDENCE_MAX_FILES} evidence files can be attached`, "EVIDENCE_TOO_MANY");
  }
  for (const f of files) {
    const name = String(f.originalname || "file");
    const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
    if (!R.EVIDENCE_EXT.includes(ext) || !R.EVIDENCE_MIME[String(f.mimetype || "").toLowerCase()]) {
      throw new PenaltyError(400, `${name}: only JPG, PNG, WEBP or PDF files are allowed`, "EVIDENCE_TYPE");
    }
    if (f.size > R.EVIDENCE_MAX_BYTES) {
      throw new PenaltyError(400, `${name}: larger than 750 KB`, "EVIDENCE_TOO_LARGE");
    }
    if (!looksLike(f.buffer, ext)) {
      throw new PenaltyError(400, `${name}: the file content does not match its type`, "EVIDENCE_TYPE");
    }
  }
};

const roleIn = (me, r) => ({
  isEmployee: Number(r.employee_id) === me.id,
  isRaiser: Number(r.imposed_by) === me.id,
  isReviewer: r.reviewer_id !== null && Number(r.reviewer_id) === me.id,
  isAdmin: me.isAdmin,
});

const canSee = (me, r) => {
  const x = roleIn(me, r);
  return x.isEmployee || x.isRaiser || x.isReviewer || x.isAdmin;
};

const responseWindowOver = (r, today) => !!r.response_due_date && String(r.response_due_date).slice(0, 10) < today;

const actionsFor = (me, r, today) => {
  const x = roleIn(me, r);
  const open = OPEN_STATUSES.includes(r.request_status);
  const independent = !x.isEmployee && !x.isRaiser;
  const reviewReady = r.request_status === STATUS.PENDING_REVIEW
    || (r.request_status === STATUS.PENDING_RESPONSE && responseWindowOver(r, today));
  return {
    can_respond: x.isEmployee && r.request_status === STATUS.PENDING_RESPONSE,
    can_decide: x.isReviewer && me.canReview && independent && reviewReady,
    can_assign_reviewer: x.isAdmin && open,
    can_withdraw: (x.isRaiser || x.isAdmin) && !x.isEmployee && open,
    can_whatsapp: (x.isRaiser || x.isAdmin) && !x.isEmployee && r.request_status !== STATUS.WITHDRAWN,
  };
};

const stageLabel = (r, today) => {
  if (r.request_status === STATUS.PENDING_RESPONSE) {
    return responseWindowOver(r, today) ? "Response window closed - pending review" : STATUS_LABEL.PENDING_RESPONSE;
  }
  if (r.request_status === STATUS.PENDING_REVIEW && !r.reviewer_id) return "Pending reviewer assignment";
  return STATUS_LABEL[r.request_status] || r.request_status;
};

const shape = (r, me, today) => ({
  id: Number(r.id),
  request_no: r.request_no,
  employee_id: Number(r.employee_id),
  employee_name: r.employee_name,
  employee_designation: r.employee_designation || null,
  raised_by: Number(r.imposed_by) || null,
  raised_by_name: r.raised_by_name || null,
  requested_at: r.requested_at,
  incident_date: r.incident_date ? String(r.incident_date).slice(0, 10) : null,
  rule_violated: r.rule_violated,
  incident_location: r.incident_location,
  proposed_action: r.proposed_action,
  proposed_action_label: ACTIONS[r.proposed_action] || r.proposed_action,
  proposed_amount: R.money(r.proposed_amount),
  incident_details: r.incident_details,
  status: r.request_status,
  status_label: STATUS_LABEL[r.request_status] || r.request_status,
  stage_label: stageLabel(r, today),
  response_due_date: r.response_due_date ? String(r.response_due_date).slice(0, 10) : null,
  employee_response: r.employee_response || null,
  employee_responded_at: r.employee_responded_at || null,
  reviewer_id: r.reviewer_id ? Number(r.reviewer_id) : null,
  reviewer_name: r.reviewer_name || null,
  decision: r.decision || null,
  final_action: r.final_action || null,
  final_action_label: r.final_action ? ACTIONS[r.final_action] || r.final_action : null,
  final_amount: r.final_amount === null || r.final_amount === undefined ? null : R.money(r.final_amount),
  decision_remarks: r.decision_remarks || null,
  decided_by_name: r.decided_by_name || null,
  decided_at: r.decided_at || null,
  withdrawn_at: r.withdrawn_at || null,
  withdraw_reason: r.withdraw_reason || null,
  my_role: (() => {
    const x = roleIn(me, r);
    if (x.isEmployee) return "EMPLOYEE";
    if (x.isReviewer) return "REVIEWER";
    if (x.isRaiser) return "RAISED_BY_ME";
    return x.isAdmin ? "ADMIN" : null;
  })(),
});

const loadVisible = async (req, me) => {
  const id = idOf(req.params.id);
  const r = await M.getRequest(id);
  if (!r) throw new PenaltyError(404, "Penalty request not found");
  if (!canSee(me, r)) throw new PenaltyError(403, "You cannot view this penalty request", "NOT_YOURS");
  return r;
};

const withUrls = async (rows) =>
  Promise.all(
    rows.map(async (e) => {
      let url = null;
      try {
        url = await getPresignedUrl(e.file_path);
      } catch (_) {
        url = null;
      }
      return {
        id: Number(e.id),
        original_name: e.original_name,
        mime_type: e.mime_type,
        size_bytes: Number(e.size_bytes) || 0,
        uploaded_at: e.uploaded_at,
        uploaded_by_name: e.uploaded_by_name || null,
        url,
      };
    }),
  );

// ------------------------------------------------------------------ meta
exports.meta = wrap(async (req, res) => {
  const me = await accessOf(req);
  ok(res, {
    can_raise: me.canRaise,
    can_review: me.canReview,
    is_admin: me.isAdmin,
    actions: Object.entries(ACTIONS).map(([key, label]) => ({ key, label, needs_amount: key === R.AMOUNT_ACTION })),
    statuses: Object.entries(STATUS_LABEL).map(([key, label]) => ({ key, label })),
    evidence: { max_files: R.EVIDENCE_MAX_FILES, max_kb: R.EVIDENCE_MAX_BYTES / 1024, extensions: R.EVIDENCE_EXT },
    response_days: R.RESPONSE_DAYS,
    note:
      "A request is an allegation, not a finding. The employee can respond before an independent reviewer decides. " +
      "Approved requests do not trigger payroll deductions. If no independent authority is configured, the request " +
      "remains pending reviewer assignment.",
  });
});

exports.employees = wrap(async (req, res) => {
  const me = await accessOf(req);
  if (!me.canRaise) throw new PenaltyError(403, "You do not have permission to raise penalty requests", "NO_PERMISSION");
  ok(res, await M.listEmployees({ search: clean(req.query.search).slice(0, 60), exceptUserId: me.id }));
});

// ------------------------------------------------------------------ raise
exports.create = wrap(async (req, res) => {
  const me = await accessOf(req);
  if (!me.canRaise) throw new PenaltyError(403, "You do not have permission to raise penalty requests", "NO_PERMISSION");
  const b = req.body || {};

  const errors = {};
  const employeeId = Number(b.employee_id);
  if (!Number.isInteger(employeeId) || employeeId <= 0) errors.employee_id = "Select the employee concerned";
  const incidentDate = clean(b.incident_date);
  const today = await todayYmd();
  if (!validDate(incidentDate)) errors.incident_date = "Select the incident date";
  else if (incidentDate > today) errors.incident_date = "The incident date cannot be in the future";
  const rule = clean(b.rule_violated);
  if (rule.length < 3) errors.rule_violated = "Enter the policy name and clause";
  else if (rule.length > 255) errors.rule_violated = "At most 255 characters";
  const location = clean(b.incident_location);
  if (location.length < 2) errors.incident_location = "Enter the incident location";
  else if (location.length > 255) errors.incident_location = "At most 255 characters";
  const action = clean(b.proposed_action).toUpperCase();
  if (!ACTIONS[action]) errors.proposed_action = "Select the proposed action";
  let amount = 0;
  const rawAmount = clean(b.proposed_amount);
  if (rawAmount !== "") {
    amount = Number(rawAmount);
    if (!Number.isFinite(amount) || amount < 0) errors.proposed_amount = "Enter a valid amount";
    else if (amount > 10000000) errors.proposed_amount = "Amount is too large";
  }
  if (action === R.AMOUNT_ACTION && !(amount > 0)) errors.proposed_amount = "Enter the proposed amount for a monetary penalty";
  if (action && action !== R.AMOUNT_ACTION) amount = 0; // an amount applies to a monetary penalty only
  const details = clean(b.incident_details);
  if (details.length < 20) errors.incident_details = "Describe the incident (at least 20 characters)";
  else if (details.length > 5000) errors.incident_details = "At most 5000 characters";
  if (!["1", "true", "yes", "on"].includes(clean(b.declaration).toLowerCase())) {
    errors.declaration = "Confirm that this request is factual and made in good faith";
  }
  if (Object.keys(errors).length) {
    throw new PenaltyError(400, Object.values(errors)[0], "VALIDATION", { errors });
  }

  if (employeeId === me.id) throw new PenaltyError(400, "You cannot raise a penalty request against yourself", "SELF");
  const employee = await M.getUser(employeeId);
  if (!employee || Number(employee.is_active) === 0) throw new PenaltyError(404, "Employee not found or inactive", "EMPLOYEE_NOT_FOUND");

  const files = (req.files && req.files.evidence) || [];
  checkEvidence(files);
  const uploads = [];
  for (const f of files) {
    const up = await uploadFileToMinio(f, R.UPLOAD_TYPE);
    uploads.push({ filePath: up.object_path, originalName: String(f.originalname || "evidence").slice(0, 255), mimeType: f.mimetype, sizeBytes: f.size });
  }

  const result = await txn(async (conn) => {
    const id = await M.insertRequest(conn, {
      employeeId, raisedBy: me.id, incidentDate, rule, location, action, amount: R.money(amount), details,
      responseDays: R.RESPONSE_DAYS,
    });
    const no = R.requestNo(id);
    await M.setRequestNo(conn, id, no);
    await M.insertEvidence(conn, id, uploads, me.id);
    await M.addHistory(conn, { penaltyId: id, action: "RAISED", actionBy: me.id, toStatus: STATUS.PENDING_RESPONSE });

    // independent reviewer: a PENALTY_REVIEW holder who is neither the employee nor the raiser
    const pool = await M.reviewerPool([employeeId, me.id], conn);
    const reviewer = pool[0] || null;
    if (reviewer) {
      await M.setReviewer(conn, id, reviewer.id, null);
      await M.addHistory(conn, { penaltyId: id, action: "REVIEWER_ASSIGNED", actionBy: null, remarks: `${reviewer.name} (automatic)` });
      await notify(conn, [reviewer.id], {
        type: "PEN_ASSIGNED",
        title: `Penalty request ${no} assigned to you for review`,
        message: `${employee.name} · incident ${R.fmtDate(incidentDate)}. You can decide after the employee's response.`,
        requestId: id,
      });
    } else {
      await notify(conn, await M.getAdminIds([employeeId, me.id], conn), {
        type: "PEN_REVIEWER_NEEDED",
        title: `Penalty request ${no} needs an independent reviewer`,
        message: `No user holds the PENALTY_REVIEW permission. Assign a reviewer to ${no}.`,
        requestId: id,
      });
    }

    await notify(conn, [employeeId], {
      type: "PEN_RAISED",
      title: `Penalty request ${no} raised against you`,
      message: `Incident ${R.fmtDate(incidentDate)} · ${rule}. This is a request, not a decision. Open it to view the details and submit your response.`,
      requestId: id,
    });
    return { id, no, reviewer };
  });

  ok(
    res,
    {
      id: result.id,
      request_no: result.no,
      status: STATUS.PENDING_RESPONSE,
      reviewer_name: result.reviewer ? result.reviewer.name : null,
      pending_reviewer_assignment: !result.reviewer,
      evidence_count: uploads.length,
    },
    `Penalty request ${result.no} submitted. ${employee.name} has been notified in the app.`,
    201,
  );
});

// ------------------------------------------------------------------ list / detail
exports.list = wrap(async (req, res) => {
  const me = await accessOf(req);
  let scope = clean(req.query.scope).toLowerCase() || "involved";
  if (!["involved", "mine", "raised", "review", "all"].includes(scope)) scope = "involved";
  if (scope === "all" && !me.isAdmin) throw new PenaltyError(403, "Only Admin can see every penalty request", "NO_PERMISSION");
  const status = clean(req.query.status).toUpperCase();
  if (status && !STATUS_LABEL[status]) throw new PenaltyError(400, "Unknown status");
  const today = await todayYmd();
  const out = await M.listRequests({
    scope, userId: me.id, search: clean(req.query.search).slice(0, 60), status,
    page: req.query.page, limit: req.query.limit,
  });
  ok(res, {
    items: out.rows.map((r) => shape(r, me, today)),
    pagination: { page: out.page, limit: out.limit, total: out.total, total_pages: Math.max(1, Math.ceil(out.total / out.limit)) },
    scope,
  });
});

exports.detail = wrap(async (req, res) => {
  const me = await accessOf(req);
  const r = await loadVisible(req, me);
  const today = await todayYmd();
  ok(res, {
    request: shape(r, me, today),
    evidence: await withUrls(await M.listEvidence(r.id)),
    history: await M.getHistory(r.id),
    actions: actionsFor(me, r, today),
  });
});

// ------------------------------------------------------------------ employee response
exports.respond = wrap(async (req, res) => {
  const me = await accessOf(req);
  const id = idOf(req.params.id);
  const text = clean((req.body || {}).response);
  if (text.length < 10) throw new PenaltyError(400, "Write your response (at least 10 characters)", "VALIDATION");
  if (text.length > 5000) throw new PenaltyError(400, "At most 5000 characters", "VALIDATION");
  const out = await txn(async (conn) => {
    const r = await M.getRequest(id, { lock: true }, conn);
    if (!r) throw new PenaltyError(404, "Penalty request not found");
    if (Number(r.employee_id) !== me.id) throw new PenaltyError(403, "Only the employee concerned can respond", "NOT_YOURS");
    if (r.request_status !== STATUS.PENDING_RESPONSE) {
      throw new PenaltyError(409, `A response can no longer be submitted (${STATUS_LABEL[r.request_status] || r.request_status})`, "NOT_OPEN");
    }
    await M.saveResponse(conn, id, text);
    await M.addHistory(conn, { penaltyId: id, action: "EMPLOYEE_RESPONDED", actionBy: me.id, fromStatus: r.request_status, toStatus: STATUS.PENDING_REVIEW });
    await M.clearNotifications(conn, id, ["PEN_RAISED"], [me.id]);
    const to = [r.reviewer_id, r.imposed_by].filter(Boolean).map(Number).filter((x) => x !== me.id);
    await notify(conn, to, {
      type: "PEN_RESPONDED",
      title: `Employee response received on ${r.request_no}`,
      message: r.reviewer_id ? "The request is ready for independent review." : "The request is waiting for a reviewer to be assigned.",
      requestId: id,
    });
    if (!r.reviewer_id) {
      await notify(conn, await M.getAdminIds([r.employee_id, r.imposed_by], conn), {
        type: "PEN_REVIEWER_NEEDED",
        title: `Penalty request ${r.request_no} needs an independent reviewer`,
        message: "The employee has responded. Assign a reviewer.",
        requestId: id,
      });
    }
    return r;
  });
  ok(res, { id, status: STATUS.PENDING_REVIEW }, `Your response to ${out.request_no} has been recorded`);
});

// ------------------------------------------------------------------ reviewer assignment (Admin)
exports.reviewers = wrap(async (req, res) => {
  const me = await accessOf(req);
  if (!me.isAdmin) throw new PenaltyError(403, "Only Admin can assign a reviewer", "NO_PERMISSION");
  const r = await loadVisible(req, me);
  ok(res, await M.assignableReviewers([r.employee_id, r.imposed_by]));
});

exports.assign = wrap(async (req, res) => {
  const me = await accessOf(req);
  if (!me.isAdmin) throw new PenaltyError(403, "Only Admin can assign a reviewer", "NO_PERMISSION");
  const id = idOf(req.params.id);
  const reviewerId = idOf((req.body || {}).reviewer_id, "reviewer");
  const out = await txn(async (conn) => {
    const r = await M.getRequest(id, { lock: true }, conn);
    if (!r) throw new PenaltyError(404, "Penalty request not found");
    if (!OPEN_STATUSES.includes(r.request_status)) throw new PenaltyError(409, "The request is already closed", "NOT_OPEN");
    if ([Number(r.employee_id), Number(r.imposed_by)].includes(reviewerId)) {
      throw new PenaltyError(400, "The reviewer must be independent: not the employee and not the person who raised the request", "NOT_INDEPENDENT");
    }
    const allowed = await M.assignableReviewers([r.employee_id, r.imposed_by], conn);
    const reviewer = allowed.find((u) => Number(u.id) === reviewerId);
    if (!reviewer) throw new PenaltyError(400, "This user cannot review penalty requests (PENALTY_REVIEW permission or Admin needed)", "NOT_REVIEWER");
    await M.setReviewer(conn, id, reviewerId, me.id);
    await M.addHistory(conn, { penaltyId: id, action: "REVIEWER_ASSIGNED", actionBy: me.id, remarks: reviewer.name });
    if (r.reviewer_id && Number(r.reviewer_id) !== reviewerId) {
      await M.clearNotifications(conn, id, ["PEN_ASSIGNED", "PEN_RESPONDED"], [Number(r.reviewer_id)]);
    }
    await M.clearNotifications(conn, id, ["PEN_REVIEWER_NEEDED"]);
    await notify(conn, [reviewerId], {
      type: "PEN_ASSIGNED",
      title: `Penalty request ${r.request_no} assigned to you for review`,
      message: r.request_status === STATUS.PENDING_REVIEW ? "The employee has responded; it is ready for your review." : "You can decide after the employee's response.",
      requestId: id,
    });
    return { r, reviewer };
  });
  ok(res, { id, reviewer_id: reviewerId, reviewer_name: out.reviewer.name }, `${out.reviewer.name} will review ${out.r.request_no}`);
});

// ------------------------------------------------------------------ independent review
exports.decide = wrap(async (req, res) => {
  const me = await accessOf(req);
  const id = idOf(req.params.id);
  const b = req.body || {};
  const decision = clean(b.decision).toUpperCase();
  if (![STATUS.APPROVED, STATUS.REJECTED].includes(decision)) throw new PenaltyError(400, "Choose Approve or Reject", "VALIDATION");
  const remarks = clean(b.remarks);
  if (remarks.length < 5) throw new PenaltyError(400, "Write the review remarks (at least 5 characters)", "VALIDATION");
  if (remarks.length > 2000) throw new PenaltyError(400, "At most 2000 characters", "VALIDATION");
  let finalAction = null;
  let finalAmount = null;
  if (decision === STATUS.APPROVED) {
    finalAction = clean(b.final_action).toUpperCase();
    if (!ACTIONS[finalAction]) throw new PenaltyError(400, "Select the final action", "VALIDATION");
    finalAmount = 0;
    if (finalAction === R.AMOUNT_ACTION) {
      finalAmount = Number(b.final_amount);
      if (!Number.isFinite(finalAmount) || finalAmount <= 0 || finalAmount > 10000000) {
        throw new PenaltyError(400, "Enter the final amount for a monetary penalty", "VALIDATION");
      }
      finalAmount = R.money(finalAmount);
    }
  }
  if (!me.canReview) throw new PenaltyError(403, "You do not have permission to review penalty requests", "NO_PERMISSION");
  const today = await todayYmd();
  const out = await txn(async (conn) => {
    const r = await M.getRequest(id, { lock: true }, conn);
    if (!r) throw new PenaltyError(404, "Penalty request not found");
    if (!r.reviewer_id || Number(r.reviewer_id) !== me.id) throw new PenaltyError(403, "Only the assigned reviewer can decide this request", "NOT_REVIEWER");
    if ([Number(r.employee_id), Number(r.imposed_by)].includes(me.id)) {
      throw new PenaltyError(403, "The reviewer must be independent of the employee and of the person who raised the request", "NOT_INDEPENDENT");
    }
    if (!OPEN_STATUSES.includes(r.request_status)) throw new PenaltyError(409, "The request is already closed", "NOT_OPEN");
    if (r.request_status === STATUS.PENDING_RESPONSE && !responseWindowOver(r, today)) {
      throw new PenaltyError(409, `The employee can respond until ${R.fmtDate(r.response_due_date)}. Decide after the response or after that date.`, "AWAITING_RESPONSE");
    }
    await M.saveDecision(conn, id, { status: decision, finalAction, finalAmount, remarks, decidedBy: me.id });
    await M.addHistory(conn, { penaltyId: id, action: decision, actionBy: me.id, fromStatus: r.request_status, toStatus: decision, remarks });
    await M.clearNotifications(conn, id, ["PEN_ASSIGNED", "PEN_RESPONDED", "PEN_REVIEWER_NEEDED", "PEN_RAISED"]);
    const verdict = decision === STATUS.APPROVED
      ? `Approved: ${ACTIONS[finalAction]}${finalAction === R.AMOUNT_ACTION ? ` (₹${finalAmount})` : ""}`
      : "Rejected";
    await notify(conn, [r.employee_id, r.imposed_by].map(Number).filter((x) => x !== me.id), {
      type: "PEN_DECIDED",
      title: `Penalty request ${r.request_no}: ${decision === STATUS.APPROVED ? "approved" : "rejected"} by the reviewer`,
      message: `${verdict}. Remarks: ${remarks}`,
      requestId: id,
    });
    return r;
  });
  ok(res, { id, status: decision }, `${out.request_no} ${decision === STATUS.APPROVED ? "approved" : "rejected"}`);
});

// ------------------------------------------------------------------ withdraw
exports.withdraw = wrap(async (req, res) => {
  const me = await accessOf(req);
  const id = idOf(req.params.id);
  const reason = clean((req.body || {}).reason);
  if (reason.length < 5) throw new PenaltyError(400, "Write why the request is withdrawn (at least 5 characters)", "VALIDATION");
  const out = await txn(async (conn) => {
    const r = await M.getRequest(id, { lock: true }, conn);
    if (!r) throw new PenaltyError(404, "Penalty request not found");
    const isRaiser = Number(r.imposed_by) === me.id;
    if (!(isRaiser || me.isAdmin) || Number(r.employee_id) === me.id) {
      throw new PenaltyError(403, "Only the person who raised the request or Admin can withdraw it", "NO_PERMISSION");
    }
    if (!OPEN_STATUSES.includes(r.request_status)) throw new PenaltyError(409, "The request is already closed", "NOT_OPEN");
    await M.saveWithdraw(conn, id, { reason: reason.slice(0, 1000) });
    await M.addHistory(conn, { penaltyId: id, action: "WITHDRAWN", actionBy: me.id, fromStatus: r.request_status, toStatus: STATUS.WITHDRAWN, remarks: reason });
    await M.clearNotifications(conn, id, ["PEN_ASSIGNED", "PEN_RESPONDED", "PEN_REVIEWER_NEEDED", "PEN_RAISED"]);
    await notify(conn, [r.employee_id, r.reviewer_id].filter(Boolean).map(Number).filter((x) => x !== me.id), {
      type: "PEN_WITHDRAWN",
      title: `Penalty request ${r.request_no} withdrawn`,
      message: reason.slice(0, 500),
      requestId: id,
    });
    return r;
  });
  ok(res, { id, status: STATUS.WITHDRAWN }, `${out.request_no} withdrawn`);
});

// ------------------------------------------------------------------ WhatsApp (click-to-chat; nothing is sent by the server)
const whatsappText = (r) => {
  const lines = [
    `*Penalty request ${r.request_no}* (JSC CRM)`,
    `Dear ${r.employee_name},`,
    "A penalty request has been raised regarding the incident below. It is a request, not a final decision: you can submit your explanation in the JSC CRM app before an independent reviewer decides.",
    "",
    `Incident date: ${R.fmtDate(r.incident_date)}`,
    `Rule / guideline: ${r.rule_violated}`,
    `Location: ${r.incident_location}`,
    `Proposed action: ${ACTIONS[r.proposed_action] || r.proposed_action}`,
  ];
  if (r.proposed_action === R.AMOUNT_ACTION && Number(r.proposed_amount) > 0) {
    lines.push(`Proposed amount: Rs. ${R.money(r.proposed_amount).toFixed(2)}`);
  }
  lines.push("", `View and respond: JSC CRM app > Profile > Penalty Requests > ${r.request_no}`);
  return lines.join("\n");
};

exports.whatsapp = wrap(async (req, res) => {
  const me = await accessOf(req);
  const r = await loadVisible(req, me);
  const today = await todayYmd();
  if (!actionsFor(me, r, today).can_whatsapp) {
    throw new PenaltyError(403, "Only the person who raised the request or Admin can message the employee", "NO_PERMISSION");
  }
  const emp = await M.getUser(r.employee_id, { withContact: true });
  const phone = R.whatsappNumber(emp && emp.contact_no);
  if (!phone) {
    throw new PenaltyError(404, `No valid mobile number is saved for ${r.employee_name}. Update it in the employee record.`, "NO_PHONE");
  }
  ok(res, { phone, employee_name: r.employee_name, request_no: r.request_no, message: whatsappText(r) });
});

// the app reports that WhatsApp was opened; this is NOT a delivery or "sent" confirmation
exports.whatsappOpened = wrap(async (req, res) => {
  const me = await accessOf(req);
  const r = await loadVisible(req, me);
  const today = await todayYmd();
  if (!actionsFor(me, r, today).can_whatsapp) throw new PenaltyError(403, "Not allowed", "NO_PERMISSION");
  await txn((conn) =>
    M.addHistory(conn, {
      penaltyId: r.id,
      action: "WHATSAPP_OPENED",
      actionBy: me.id,
      remarks: "WhatsApp opened with the prefilled message; sending is done by the user in WhatsApp and is not confirmed here",
    }),
  );
  ok(res, { id: Number(r.id) }, "Noted");
});


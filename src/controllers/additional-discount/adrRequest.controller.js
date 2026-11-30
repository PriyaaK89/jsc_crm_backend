// Additional Discount (ADR): requests — create, edit, submit, list, detail, clarification
// reply, cancel, history, attachments.
const db = require("../../config/db");
const X = require("./adrHelpers");
const M = require("../../models/additional-discount/adrRequest.model");
const R = require("../../models/additional-discount/adrReport.model");
const S = require("../../models/additional-discount/adrSettings.model");
const A = require("../../services/additional-discount/adrAccess");
const W = require("../../services/additional-discount/adrWorkflow");
const K = require("../../services/additional-discount/adrConstants");
const AP = require("../../models/business-plan/bpApproval.model");
const OL = require("../../services/additional-discount/adrOrderLink"); // NEW (crm9)
const { uploadFileToMinio, getPresignedUrl } = require("../../utils/fileUpload");

const { HttpError, ok, wrap } = X;
const { CODES, STATUS } = K;

// ---------------------------------------------------------------- access summary
const meBlock = async (req) => {
  const acc = await A.access(req);
  const settings = await S.getSettings();
  const me = await A.loadNode(db, req.user.id);
  const isRsmRole = !!me && AP.isFinalRole({ job_role: me.job_role, job_role_id: me.job_role_id, job_role_level: me.job_role_level }, AP.parseRoles(settings.rsm_job_roles));
  const c = (code) => A.has(acc, code);
  const canFinal = A.canFinal(acc);
  const queue = await R.myQueue({ userId: req.user.id, canFinal });
  return {
    id: req.user.id,
    name: me ? me.name : null,
    role: acc.role,
    job_role: me ? me.job_role : null,
    is_admin: !!acc.isAdmin,
    is_rsm_role: isRsmRole,
    can_view: c(CODES.VIEW) || c(CODES.CREATE),
    can_create: c(CODES.CREATE),
    can_edit: c(CODES.EDIT) || c(CODES.CREATE),
    can_cancel: c(CODES.CANCEL),
    can_cancel_own: c(CODES.CANCEL) || c(CODES.CREATE),
    can_rsm_approve: isRsmRole || queue.pending_rsm_for_me > 0,
    can_view_rsm_queue: c(CODES.RSM_QUEUE),
    can_final_approve: canFinal,
    can_view_all: c(CODES.VIEW_ALL),
    can_view_team: c(CODES.VIEW_TEAM),
    can_view_reports: c(CODES.REPORTS),
    can_manage_settings: c(CODES.SETTINGS),
    can_open_module:
      acc.isAdmin || Object.values(CODES).some((x) => acc.codes.has(x)) || isRsmRole || queue.pending_rsm_for_me > 0,
    queue,
  };
};

exports.me = wrap(async (req, res) => ok(res, await meBlock(req)));

exports.formData = wrap(async (req, res) => {
  const settings = await S.getSettings();
  ok(res, {
    reasons: await S.listReasons(),
    discount_types: [
      { value: "PERCENT", label: "% of selling price" },
      { value: "AMOUNT", label: "₹ per unit" },
    ],
    order_link_types: K.ORDER_LINK_TYPES,
    linkable_order_types: OL.LINKABLE_TYPES, // NEW: these need a real Sales Order (eligible-orders)
    payment_terms: K.PAYMENT_TERMS,
    settings: {
      validity_days: settings.validity_days,
      max_discount_pct: settings.max_discount_pct,
      require_attachment: settings.require_attachment,
      max_attachments: settings.max_attachments,
      max_attachment_mb: settings.max_attachment_mb,
    },
    regular_discount_note: "No regular discount is set up in the CRM, so it is ₹0 on every product.",
  });
});

exports.parties = wrap(async (req, res) => {
  const acc = await A.access(req);
  const search = X.text(req.query.search, "Search", { max: 100 }) || "";
  ok(res, await M.searchParties({ userId: req.user.id, all: acc.isAdmin, search, limit: 50 }));
});

// NEW — Sales Orders that can be linked to an ADR of this party:
// the caller's own SALES orders still PENDING in the Junior / Dispatcher / Senior workflow
// (not returned, rejected or approved). ?party_ledger_id=<id>
exports.eligibleOrders = wrap(async (req, res) => {
  const partyId = X.toId(req.query.party_ledger_id, "party");
  const party = await A.partyAllowed(req, partyId);
  if (!party.ok) throw new HttpError(400, party.reason);
  ok(res, await OL.listEligible({ employeeId: req.user.id, partyLedgerId: partyId }));
});

exports.products = wrap(async (req, res) => {
  const search = X.text(req.query.search, "Search", { max: 100 }) || "";
  ok(res, await M.searchProducts({ search, limit: 30 }));
});

// live calculation for the form (nothing saved). body: { party_ledger_id?, items: [...] }
exports.calculate = wrap(async (req, res) => {
  const settings = await S.getSettings();
  const lines = await W.buildLines(req.body.items, settings);
  const partyId = X.optId(req.body.party_ledger_id, "party");
  const excludeId = X.optId(req.body.request_id, "request") || 0;
  const ids = lines.map((l) => l.stock_item_id);
  ok(res, {
    lines,
    totals: W.totalsOf(lines),
    in_approval: partyId ? await M.openConflicts(partyId, ids, excludeId) : [],
    active_approvals: partyId ? await M.activeApprovalsFor(partyId, ids, excludeId) : [],
  });
});

// ---------------------------------------------------------------- list
// tab: all | mine | team | to_decide | pending_rsm | pending_final | clarification |
//      approved | rejected | expired | cancelled | draft
exports.list = wrap(async (req, res) => {
  const acc = await A.access(req);
  const scope = await A.listScope(req);
  const me = Number(req.user.id);
  const canFinal = A.canFinal(acc);
  const tab = String(req.query.tab || "all").toLowerCase();
  const f = { ...X.filters(req.query), ...X.page(req.query) };
  const where = [];
  const params = [];
  const scoped = () => {
    const s = A.scopeSql(scope);
    where.push(s.sql);
    params.push(...s.params);
  };
  switch (tab) {
    case "mine":
      where.push("r.requested_by = ?");
      params.push(me);
      break;
    case "draft":
      where.push("r.requested_by = ? AND r.status = 'DRAFT'");
      params.push(me);
      break;
    case "team": {
      if (!A.has(acc, CODES.VIEW_TEAM) && !acc.isAdmin && !A.has(acc, CODES.VIEW_ALL)) throw new HttpError(403, "You do not have permission to view team requests");
      const team = acc.isAdmin || A.has(acc, CODES.VIEW_ALL) ? null : await A.teamIds(req);
      if (team) {
        where.push("r.requested_by IN (?)");
        params.push(team);
      }
      where.push("r.status <> 'DRAFT'");
      break;
    }
    case "to_decide":
      where.push(`((r.status = 'PENDING_RSM' AND r.rsm_user_id = ?) ${canFinal ? "OR r.status = 'PENDING_FINAL'" : ""}) AND r.requested_by <> ?`);
      params.push(me, me);
      break;
    case "pending_rsm":
      if (acc.isAdmin || A.has(acc, CODES.VIEW_ALL) || A.has(acc, CODES.RSM_QUEUE) || canFinal) where.push("r.status = 'PENDING_RSM'");
      else {
        where.push("r.status = 'PENDING_RSM' AND r.rsm_user_id = ?");
        params.push(me);
      }
      break;
    case "pending_final":
      where.push("r.status = 'PENDING_FINAL'");
      if (!canFinal) scoped();
      break;
    case "clarification":
      where.push("r.status = 'CLARIFICATION'");
      scoped();
      break;
    case "approved":
      where.push("r.status IN ('APPROVED','PARTIALLY_APPROVED')");
      scoped();
      break;
    case "rejected":
      where.push("r.status = 'REJECTED'");
      scoped();
      break;
    case "expired":
      where.push("r.status = 'EXPIRED'");
      scoped();
      break;
    case "cancelled":
      where.push("r.status = 'CANCELLED'");
      scoped();
      break;
    case "all":
      where.push("(r.status <> 'DRAFT' OR r.requested_by = ?)");
      params.push(me);
      scoped();
      break;
    default:
      throw new HttpError(400, "Unknown list");
  }
  if (req.query.status) {
    const statuses = String(req.query.status)
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter((s) => Object.prototype.hasOwnProperty.call(STATUS, s));
    if (statuses.length) f.statuses = statuses;
  }
  const out = await M.listRequests({ ...f, where, params });
  res.status(200).json({ success: true, message: "OK", data: out.rows, pagination: out.pagination });
});

// ---------------------------------------------------------------- detail
const withUrls = async (atts) =>
  Promise.all(
    atts.map(async (a) => {
      let url = null;
      try {
        url = await getPresignedUrl(a.file_path);
      } catch (_) {
        url = null;
      }
      return { ...a, url };
    }),
  );

const actionsFor = async (req, r) => {
  const acc = await A.access(req);
  const me = Number(req.user.id);
  const owner = Number(r.requested_by) === me;
  return {
    can_edit: W.canEdit(acc, req, r),
    can_submit: owner && r.status === STATUS.DRAFT && A.has(acc, CODES.CREATE),
    can_reply: owner && r.status === STATUS.CLARIFICATION,
    can_rsm_decide: r.status === STATUS.PENDING_RSM && Number(r.rsm_user_id) === me && !owner,
    can_final_decide: r.status === STATUS.PENDING_FINAL && A.canFinal(acc) && !owner,
    can_cancel:
      (K.CANCELLABLE_OPEN.includes(r.status) && ((owner && (A.has(acc, CODES.CREATE) || A.has(acc, CODES.CANCEL))) || A.has(acc, CODES.CANCEL))) ||
      (K.ACTIVE.includes(r.status) && A.has(acc, CODES.CANCEL)),
    can_credit_review:
      !owner &&
      ((r.status === STATUS.PENDING_RSM && Number(r.rsm_user_id) === me) || (r.status === STATUS.PENDING_FINAL && A.canFinal(acc))),
    can_add_attachment: owner && [STATUS.DRAFT, STATUS.CLARIFICATION, STATUS.PENDING_RSM, STATUS.PENDING_FINAL].includes(r.status),
  };
};

const loadVisible = async (req, id) => {
  const r = await M.getRequest(id);
  if (!r) throw new HttpError(404, "Request not found");
  if (!(await A.canSeeRequest(req, r))) throw new HttpError(403, "You cannot view this request");
  return r;
};

exports.detail = wrap(async (req, res) => {
  const id = X.reqId(req);
  const r = await loadVisible(req, id);
  const settings = await S.getSettings();
  const items = await M.getItems(id);
  const ids = items.map((i) => i.stock_item_id);
  const actions = await actionsFor(req, r);
  const isApprover = actions.can_rsm_decide || actions.can_final_decide;
  let routing = null;
  if (r.status === STATUS.DRAFT || r.status === STATUS.PENDING_RSM) {
    const found = await A.findRsm(r.requested_by, settings.rsm_job_roles);
    routing = {
      rsm_user_id: found.rsm ? found.rsm.id : null,
      rsm_name: found.rsm ? found.rsm.name : null,
      route: found.rsm ? "RSM_THEN_FINAL" : "DIRECT_TO_FINAL",
      reason: found.reason,
      chain: found.chain,
    };
  }
  ok(res, {
    request: r,
    items,
    approvals: await M.listApprovals(id),
    history: await M.listHistory(id),
    attachments: await withUrls(await M.listAttachments(id)),
    utilization: await R.utilizationOfRequest(id),
    routing,
    other_open_requests: isApprover ? await M.openConflicts(r.party_ledger_id, ids, id) : [],
    other_active_approvals: isApprover || actions.can_edit ? await M.activeApprovalsFor(r.party_ledger_id, ids, id) : [],
    linked_order: r.linked_approval_id ? await OL.linkedOrderView(r.linked_approval_id) : null, // NEW (crm9)
    actions,
  });
});

exports.history = wrap(async (req, res) => {
  const id = X.reqId(req);
  await loadVisible(req, id);
  ok(res, { approvals: await M.listApprovals(id), history: await M.listHistory(id) });
});

exports.utilization = wrap(async (req, res) => {
  const id = X.reqId(req);
  await loadVisible(req, id);
  ok(res, { items: await M.getItems(id), utilization: await R.utilizationOfRequest(id) });
});

// ---------------------------------------------------------------- write
exports.create = wrap(async (req, res) => {
  const r = await W.create(req, req.body || {});
  ok(res, r, r.status === STATUS.DRAFT ? `Draft ${r.request_no} saved` : `${r.request_no} submitted (${r.status_label})`, 201);
});

exports.update = wrap(async (req, res) => {
  const r = await W.update(req, X.reqId(req), req.body || {});
  ok(res, r, `${r.request_no} saved`);
});

exports.submit = wrap(async (req, res) => {
  const r = await W.submit(req, X.reqId(req), req.body || {});
  ok(res, r, r.status === STATUS.PENDING_RSM ? `${r.request_no} sent to ${r.rsm_name} (RSM)` : `${r.request_no} sent for final approval (no RSM in the reporting line)`);
});

exports.cancel = wrap(async (req, res) => {
  const r = await W.cancel(req, X.reqId(req), req.body || {});
  ok(res, r, `${r.request_no} cancelled`);
});

// ---------------------------------------------------------------- attachments
const checkFiles = (files, settings, already) => {
  if (!files.length) throw new HttpError(400, "Choose a file");
  if (already + files.length > settings.max_attachments) throw new HttpError(400, `At most ${settings.max_attachments} documents per request`);
  for (const f of files) {
    if (!K.ALLOWED_MIME.includes(f.mimetype)) throw new HttpError(400, `${f.originalname}: only PDF, image, Word or Excel files are allowed`);
    if (f.size > settings.max_attachment_mb * 1024 * 1024) throw new HttpError(400, `${f.originalname}: larger than ${settings.max_attachment_mb} MB`);
  }
};

const store = async (files) => {
  const out = [];
  for (const f of files) {
    const up = await uploadFileToMinio(f, K.UPLOAD_TYPE);
    out.push({ filePath: up.object_path, originalName: String(f.originalname || "document").slice(0, 255), mimeType: f.mimetype, sizeBytes: f.size });
  }
  return out;
};

const filesOf = (req) => [...((req.files && req.files.files) || []), ...((req.files && req.files.file) || [])];

exports.addAttachments = wrap(async (req, res) => {
  const id = X.reqId(req);
  const settings = await S.getSettings();
  const r = await M.getRequest(id);
  if (!r) throw new HttpError(404, "Request not found");
  if (Number(r.requested_by) !== Number(req.user.id)) throw new HttpError(403, "Only the employee who raised the request can add documents");
  if (![STATUS.DRAFT, STATUS.CLARIFICATION, STATUS.PENDING_RSM, STATUS.PENDING_FINAL].includes(r.status)) {
    throw new HttpError(409, `Documents cannot be added to a request that is ${r.status_label}`);
  }
  const files = filesOf(req);
  checkFiles(files, settings, await M.countAttachments(id));
  const uploads = await store(files);
  await W.txn(async (conn) => {
    const locked = await M.getRequest(id, conn, { lock: true });
    if (![STATUS.DRAFT, STATUS.CLARIFICATION, STATUS.PENDING_RSM, STATUS.PENDING_FINAL].includes(locked.status)) throw new HttpError(409, "The request changed; please refresh");
    for (const u of uploads) {
      await M.insertAttachment(conn, { ...u, requestId: id, uploadedBy: req.user.id });
      await M.addHistory(conn, { requestId: id, round: locked.round_no, event: "ATTACHMENT_ADDED", actorId: req.user.id, actorRole: "REQUESTER", remarks: u.originalName });
    }
  });
  ok(res, await withUrls(await M.listAttachments(id)), `${uploads.length} document(s) added`, 201);
});

exports.removeAttachment = wrap(async (req, res) => {
  const id = X.reqId(req);
  const attId = X.toId(req.params.attachmentId, "document");
  await W.txn(async (conn) => {
    const r = await M.getRequest(id, conn, { lock: true });
    if (!r) throw new HttpError(404, "Request not found");
    if (Number(r.requested_by) !== Number(req.user.id)) throw new HttpError(403, "Only the employee who raised the request can remove documents");
    if (!K.EDITABLE.includes(r.status)) throw new HttpError(409, "Documents can be removed only from a draft or a request waiting for clarification");
    const a = await M.getAttachment(attId, conn);
    if (!a || Number(a.request_id) !== id) throw new HttpError(404, "Document not found");
    await M.softDeleteAttachment(conn, attId, req.user.id);
    await M.addHistory(conn, { requestId: id, round: r.round_no, event: "ATTACHMENT_REMOVED", actorId: req.user.id, actorRole: "REQUESTER", remarks: a.original_name });
  });
  ok(res, await withUrls(await M.listAttachments(id)), "Document removed");
});

// clarification reply, optionally with documents (multipart field "files")
exports.reply = wrap(async (req, res) => {
  const id = X.reqId(req);
  const settings = await S.getSettings();
  const files = filesOf(req);
  let uploads = [];
  if (files.length) {
    checkFiles(files, settings, await M.countAttachments(id));
    uploads = await store(files);
  }
  const r = await W.reply(req, id, req.body || {}, uploads);
  ok(res, r, `${r.request_no} re-submitted (${r.status_label})`);
});

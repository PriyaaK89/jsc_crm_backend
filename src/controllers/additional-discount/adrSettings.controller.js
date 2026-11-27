// Additional Discount (ADR): settings and reason master (MANAGE_ADDITIONAL_DISCOUNT_SETTINGS),
// and a manual run of the daily job.
const X = require("./adrHelpers");
const S = require("../../models/additional-discount/adrSettings.model");
const W = require("../../services/additional-discount/adrWorkflow");
const AP = require("../../models/business-plan/bpApproval.model");
const { runDaily } = require("../../services/additional-discount/adrExpiry.service");

const { HttpError, ok, wrap } = X;

const settingsView = async () => {
  const s = await S.getSettings();
  return {
    validity_days: s.validity_days,
    expiry_warning_days: s.expiry_warning_days,
    rsm_job_roles: s.rsm_job_roles,
    max_discount_pct: s.max_discount_pct,
    require_attachment: s.require_attachment,
    max_attachments: s.max_attachments,
    max_attachment_mb: s.max_attachment_mb,
    request_prefix: s.request_prefix,
    reasons: await S.listReasons({ includeInactive: true }),
  };
};

exports.get = wrap(async (req, res) => ok(res, await settingsView()));

const intIn = (v, label, min, max) => {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${label} must be a whole number from ${min} to ${max}`);
  return String(n);
};

exports.update = wrap(async (req, res) => {
  const b = req.body || {};
  const values = {};
  const set = (k, v) => {
    if (v !== undefined) values[k] = v;
  };
  set("validity_days", intIn(b.validity_days, "Validity days", 1, 365));
  set("expiry_warning_days", intIn(b.expiry_warning_days, "Expiry warning days", 0, 60));
  set("max_attachments", intIn(b.max_attachments, "Maximum documents", 1, 20));
  set("max_attachment_mb", intIn(b.max_attachment_mb, "Maximum document size", 1, 10));
  if (b.rsm_job_roles !== undefined) {
    const v = X.text(b.rsm_job_roles, "RSM job roles", { required: true, max: 300 });
    if (!AP.parseRoles(v).length) throw new HttpError(400, "Enter at least one job role, id:<n> or level:<n>");
    values.rsm_job_roles = v;
  }
  if (b.max_discount_pct !== undefined) {
    if (b.max_discount_pct === null || b.max_discount_pct === "") values.max_discount_pct = "";
    else {
      const n = Number(b.max_discount_pct);
      if (!Number.isFinite(n) || n <= 0 || n >= 100) throw new HttpError(400, "Maximum discount % must be above 0 and below 100 (blank = no cap)");
      values.max_discount_pct = String(Math.round(n * 100) / 100);
    }
  }
  if (b.require_attachment !== undefined) values.require_attachment = [true, 1, "1", "true"].includes(b.require_attachment) ? "1" : "0";
  if (b.request_prefix !== undefined) {
    const p = String(b.request_prefix || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 10);
    if (!p) throw new HttpError(400, "Request prefix must have letters or digits");
    values.request_prefix = p;
  }
  if (!Object.keys(values).length) throw new HttpError(400, "Nothing to save");
  const before = await settingsView();
  await W.txn(async (conn) => {
    await S.saveSettings(conn, values, req.user.id);
  });
  console.log(`[ADR] settings changed by user ${req.user.id}:`, JSON.stringify({ before: Object.fromEntries(Object.keys(values).map((k) => [k, before[k]])), after: values }));
  ok(res, await settingsView(), "Settings saved");
});

exports.addReason = wrap(async (req, res) => {
  const reason = X.text((req.body || {}).reason, "Reason", { required: true, max: 150 });
  if (await S.findReasonByName(reason)) throw new HttpError(409, "This reason already exists");
  await W.txn((conn) => S.addReason(conn, { reason }, req.user.id));
  ok(res, await S.listReasons({ includeInactive: true }), "Reason added", 201);
});

exports.updateReason = wrap(async (req, res) => {
  const id = X.toId(req.params.reasonId, "reason");
  const current = await S.getReason(id);
  if (!current) throw new HttpError(404, "Reason not found");
  const b = req.body || {};
  const reason = b.reason !== undefined ? X.text(b.reason, "Reason", { required: true, max: 150 }) : undefined;
  if (reason && reason.toLowerCase() !== current.reason.toLowerCase()) {
    const other = await S.findReasonByName(reason);
    if (other && other !== id) throw new HttpError(409, "This reason already exists");
  }
  if (current.reason.toLowerCase() === "other" && (b.is_active === false || b.is_active === 0 || b.is_active === "0")) {
    throw new HttpError(400, "\"Other\" cannot be switched off");
  }
  const sortOrder = b.sort_order !== undefined ? Number(intIn(b.sort_order, "Order", 0, 9999)) : undefined;
  const isActive = b.is_active !== undefined ? [true, 1, "1", "true"].includes(b.is_active) : undefined;
  await W.txn((conn) => S.updateReason(conn, id, { reason, sortOrder, isActive }));
  ok(res, await S.listReasons({ includeInactive: true }), "Reason saved");
});

exports.runJob = wrap(async (req, res) => {
  ok(res, await runDaily(), "Daily job finished");
});

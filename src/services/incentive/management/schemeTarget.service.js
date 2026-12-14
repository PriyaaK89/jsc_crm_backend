// services/incentive/management/schemeTarget.service.js — NEW (Incentive Management, Dec 2026)
// The Targets button on each Assignment row (decision 31): enter, edit and delete an employee's
// scheme target for a period, per target type. Rules:
//   * only the scheme's target types that use a scheme target (ABS Booking, Productive Visit,
//     Order Booking, Crop-/Item-/Quantity-Wise, Farmer Meeting, Field Demonstration, Overdue Recovery);
//   * only for an employee assigned to the scheme, and only for one of the scheme's periods;
//   * a second target for the same scheme, employee, type and period is refused (unique key + 409);
//   * no change once that employee's calculation for the period is in approval or later (Batch 1 rule);
//   * every create / edit / delete is written to incentive_scheme_target_history and the audit log.
const db = require("../../../config/db");
const M = require("../../../models/incentive/management/scheme.model");
const A = require("../../../models/incentive/incentiveApproval.model");
const V = require("./constants");
const { withTx, money, posInt, text, periodsForScheme } = require("./common");
const { bad, notFound, conflict, forbidden } = require("../incentiveError");
const { context, requireAny, canSeeEmployee, INC } = require("./access");

// target types of a scheme version that need a scheme target
const schemeTargetTypes = (version) => {
  if (!version || version.method !== "V2") return [];
  const cfg = (version.config && version.config.cfg) || {};
  const codes = [cfg.target_type, cfg.team_target_type, ...((cfg.weights || []).map((w) => w.target_type))].filter(Boolean);
  return [...new Set(codes)].map(V.ttByCode).filter((t) => t && t.source === "SCHEME");
};

const typeOptions = async (conn, s) => {
  const versions = [await M.getVersion(conn, s.id, s.current_version)];
  if (s.draft_version) versions.push(await M.getVersion(conn, s.id, s.draft_version));
  const all = versions.flatMap(schemeTargetTypes);
  return all.filter((t, i) => all.findIndex((x) => x.code === t.code) === i);
};

const toApi = (t) => {
  const tt = V.ttByCode(t.target_type);
  return { ...t, target_type: tt ? tt.label : t.target_type, target_type_code: t.target_type, unit_label: V.UNIT_LABELS[t.unit] || t.unit || "" };
};

const managedScheme = async (conn, id, opts) => {
  const s = await M.getScheme(conn, posInt(id, "Scheme"), opts);
  if (!s) throw notFound("Scheme");
  if (s.scheme_kind !== "V2") throw conflict("V1_SCHEME", "Batch 1 schemes keep their targets on the previous Targets page.");
  return s;
};

// GET /scheme-targets/options?scheme_id=  -> the modal's dropdowns
const options = async (req, q) => {
  const ctx = await context(req);
  if (!ctx.management) throw forbidden("You do not have permission to view scheme targets.");
  const s = await managedScheme(db, q.scheme_id);
  const types = await typeOptions(db, s);
  return {
    scheme: { id: s.id, code: s.scheme_code, name: s.name, frequency: s.frequency },
    types: types.map((t) => ({ code: t.code, label: t.label, unit: t.unit, unit_label: V.UNIT_LABELS[t.unit] || "" })),
    periods: periodsForScheme(s).map((p) => ({ key: p.key, label: p.label, start: p.start, end: p.end })),
    note: types.length ? null : "This scheme's targets come from existing target systems (employee targets, visit templates or beat plans); no scheme target is needed.",
  };
};

const list = async (req, q) => {
  const ctx = await context(req);
  if (!ctx.management) throw forbidden("You do not have permission to view scheme targets.");
  const employeeId = q.employee_id ? posInt(q.employee_id, "Employee") : null;
  if (employeeId && !canSeeEmployee(ctx, employeeId)) throw forbidden("This employee is outside your scope.");
  const rows = await M.listTargets(db, { schemeId: q.scheme_id ? posInt(q.scheme_id, "Scheme") : null, employeeId });
  return rows.filter((t) => canSeeEmployee(ctx, t.employee_id)).map(toApi);
};

const assertNotLocked = async (conn, { schemeId, employeeId, start, end }) => {
  const [[locked]] = await conn.query(
    `SELECT COUNT(*) AS n FROM incentive_calculations
      WHERE scheme_id = ? AND employee_id = ? AND period_start = ? AND period_end = ? AND status NOT IN ('CALCULATED','REJECTED')`,
    [schemeId, employeeId, start, end]
  );
  if (Number(locked.n)) throw conflict("CALCULATION_LOCKED", "This employee's incentive for the period is already in approval or later; its target cannot change.");
};

const create = async (req) => {
  const ctx = await context(req);
  requireAny(ctx, [INC.EDIT], "Only users with Edit Incentive Schemes can enter scheme targets.");
  const b = req.body || {};
  const employeeId = posInt(b.employee_id, "Employee");
  const value = money(b.target_value, "Target value", { allowNull: false });
  if (!(value > 0)) throw bad("Target value must be above 0 (a target of 0 or less is not a valid target).");
  const reason = text(b.reason, "Reason", { max: 255 });
  return withTx(async (conn) => {
    const s = await managedScheme(conn, b.scheme_id, { lock: true });
    if (s.status === "ARCHIVED") throw conflict("SCHEME_STATUS", "Archived schemes cannot get targets.");
    const types = await typeOptions(conn, s);
    const tt = V.ttResolve(b.target_type);
    if (!tt || !types.some((t) => t.code === tt.code)) throw bad(`Target type must be one of this scheme's scheme-target types: ${types.map((t) => t.label).join(", ") || "none"}.`);
    const period = periodsForScheme(s, 400).find((p) => p.key === b.period_key || (p.start === b.period_start && p.end === b.period_end));
    if (!period) throw bad("Choose one of the scheme's periods.");
    const [asg] = await conn.query(
      `SELECT id FROM incentive_assignments WHERE scheme_id = ? AND employee_id = ? AND status = 'ACTIVE'
         AND effective_from <= ? AND (effective_to IS NULL OR effective_to >= ?)`,
      [s.id, employeeId, period.end, period.start]
    );
    if (!asg.length) throw bad("The employee is not assigned to this scheme for that period.");
    await assertNotLocked(conn, { schemeId: s.id, employeeId, start: period.start, end: period.end });
    if (await M.findTarget(conn, { schemeId: s.id, employeeId, targetType: tt.code, start: period.start, end: period.end })) {
      throw conflict("TARGET_EXISTS", `A ${tt.label} for this employee and ${period.label} already exists. Edit it instead.`);
    }
    let id;
    try {
      id = await M.insertTarget(conn, { scheme_id: s.id, employee_id: employeeId, target_type: tt.code, period_start: period.start, period_end: period.end, target_value: value, unit: tt.unit, actor_id: ctx.userId });
    } catch (err) {
      if (err && err.code === "ER_DUP_ENTRY") throw conflict("TARGET_EXISTS", `A ${tt.label} for this employee and ${period.label} already exists.`);
      throw err;
    }
    await M.insertTargetHistory(conn, { target_id: id, action: "CREATE", scheme_id: s.id, employee_id: employeeId, target_type: tt.code, period_start: period.start, period_end: period.end, old_value: null, new_value: value, unit: tt.unit, reason, changed_by: ctx.userId });
    await A.audit(conn, { entityType: "SCHEME_TARGET", entityId: id, action: "MGMT_TARGET_CREATE", actorId: ctx.userId, detail: { scheme_id: s.id, employee_id: employeeId, target_type: tt.code, period, value } });
    return toApi(await M.getTarget(conn, id));
  });
};

const update = async (req, id) => {
  const ctx = await context(req);
  requireAny(ctx, [INC.EDIT], "Only users with Edit Incentive Schemes can edit scheme targets.");
  const b = req.body || {};
  const value = money(b.target_value, "Target value", { allowNull: false });
  if (!(value > 0)) throw bad("Target value must be above 0 (a target of 0 or less is not a valid target).");
  const reason = text(b.reason, "Reason", { max: 255 });
  return withTx(async (conn) => {
    const t = await M.getTarget(conn, posInt(id, "Target"), { lock: true });
    if (!t || !t.target_type) throw notFound("Scheme target");
    await assertNotLocked(conn, { schemeId: t.scheme_id, employeeId: t.employee_id, start: t.period_start, end: t.period_end });
    if (Number(t.target_value) === value) return toApi(t);
    await M.updateTargetValue(conn, t.id, value, ctx.userId);
    await M.insertTargetHistory(conn, { target_id: t.id, action: "UPDATE", scheme_id: t.scheme_id, employee_id: t.employee_id, target_type: t.target_type, period_start: t.period_start, period_end: t.period_end, old_value: t.target_value, new_value: value, unit: t.unit, reason, changed_by: ctx.userId });
    await A.audit(conn, { entityType: "SCHEME_TARGET", entityId: t.id, action: "MGMT_TARGET_UPDATE", actorId: ctx.userId, detail: { old_value: t.target_value, new_value: value, reason } });
    return toApi(await M.getTarget(conn, t.id));
  });
};

const remove = async (req, id) => {
  const ctx = await context(req);
  requireAny(ctx, [INC.EDIT], "Only users with Edit Incentive Schemes can delete scheme targets.");
  const reason = text((req.body || {}).reason || (req.query || {}).reason, "Reason", { max: 255 });
  return withTx(async (conn) => {
    const t = await M.getTarget(conn, posInt(id, "Target"), { lock: true });
    if (!t || !t.target_type) throw notFound("Scheme target");
    await assertNotLocked(conn, { schemeId: t.scheme_id, employeeId: t.employee_id, start: t.period_start, end: t.period_end });
    await M.insertTargetHistory(conn, { target_id: t.id, action: "DELETE", scheme_id: t.scheme_id, employee_id: t.employee_id, target_type: t.target_type, period_start: t.period_start, period_end: t.period_end, old_value: t.target_value, new_value: null, unit: t.unit, reason, changed_by: ctx.userId });
    await M.deleteTarget(conn, t.id);
    await A.audit(conn, { entityType: "SCHEME_TARGET", entityId: t.id, action: "MGMT_TARGET_DELETE", actorId: ctx.userId, detail: { target: t, reason } });
    return { ok: true, id: t.id };
  });
};

const history = async (req, id) => {
  const ctx = await context(req);
  if (!ctx.management) throw forbidden("You do not have permission to view target history.");
  const rows = await M.listTargetHistory(db, { targetId: posInt(id, "Target") });
  return rows.filter((h) => canSeeEmployee(ctx, h.employee_id)).map((h) => ({ ...h, target_type: (V.ttByCode(h.target_type) || {}).label || h.target_type || "(scheme target)" }));
};

module.exports = { options, list, create, update, remove, history, schemeTargetTypes };

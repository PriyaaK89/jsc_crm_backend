// services/incentive/management/calculation.service.js — NEW (Incentive Management, Dec 2026)
// Calculations as the prototype's screens read them (Monthly, Achievement, Calculation, Approval,
// Team, Dashboard), with the ten prototype status names (decision 2), and the approval actions.
// Approval runs on the Batch 1 engine (approvalService): configurable levels 1-5, no self-approval,
// one person one level, admin threshold / over budget at the final step, append-only history.
//   Verify  = approve at a verification level (1 Reporting Manager, 2 Accounts, 3 HR)
//   Approve = approve at an approval level (4 Management, 5 Final)  — decision 1
const db = require("../../../config/db");
const F = require("../../../models/incentive/management/finance.model");
const A = require("../../../models/incentive/incentiveApproval.model");
const CM = require("../../../models/incentive/incentiveCalculation.model");
const SRC = require("../../../models/incentive/management/source.model");
const approvals = require("../approvalService");
const V = require("./constants");
const { posInt, date, monthKey, monthPeriod, daysSince } = require("./common");
const { bad, notFound, conflict, forbidden } = require("../incentiveError");
const { context, canSeeEmployee } = require("./access");

const SELECT = `
  SELECT c.id, c.scheme_id, s.scheme_code, s.name AS scheme_name, s.scheme_kind, s.category, s.priority, s.combination_rule,
         c.scheme_version, c.employee_id, u.name AS employee_name, jr.name AS desig, u.job_role_id, u.headquarter AS hq,
         u.state, u.area, u.reporting_under,
         DATE_FORMAT(c.period_start, '%Y-%m-%d') AS period_start, DATE_FORMAT(c.period_end, '%Y-%m-%d') AS period_end, c.period_label,
         c.measure, c.method, c.target_source, c.target_type, c.target_value, c.achieved_value, c.achievement_pct, c.slab_label,
         c.detail, c.reward_desc, c.gross_amount, c.cap_applied, c.combination_amount, c.combination_applied, c.adjustment_amount,
         c.final_amount, c.status, c.current_step, c.chain_json, c.over_budget, c.dispute_open, c.status_before_dispute,
         c.submitted_at, c.locked_at, c.calculated_at, c.row_version, c.created_at, c.updated_at
    FROM incentive_calculations c
    INNER JOIN incentive_schemes s ON s.id = c.scheme_id
    INNER JOIN users u ON u.id = c.employee_id
    LEFT JOIN job_roles jr ON jr.id = u.job_role_id`;

const num = (v) => (v === null || v === undefined ? null : Number(v));
const COMBO_LABEL = Object.fromEntries(V.COMBINATION_RULES.map((c) => [c.code, c.label]));
const isMonth = (start, end) => start.slice(8) === "01" && monthPeriod(start.slice(0, 7)).end === end;

const toApi = (r, { payments = {}, maxPendingDays = null } = {}) => {
  const chain = r.chain_json ? JSON.parse(r.chain_json) : [];
  const status = V.calcStatusLabel({ status: r.status, chain, current_step: r.current_step });
  const step = chain[r.current_step];
  const pay = payments[Number(r.id)] || null;
  const pending = ["IN_APPROVAL", "ON_HOLD"].includes(r.status) ? daysSince(r.submitted_at) : null;
  const tt = r.target_type ? V.ttByCode(r.target_type) : null;
  return {
    id: Number(r.id), scheme_id: Number(r.scheme_id), scheme_code: r.scheme_code, scheme_name: r.scheme_name, scheme_kind: r.scheme_kind,
    category: r.category || "", priority: r.priority === null ? 99 : Number(r.priority), combination_rule: COMBO_LABEL[r.combination_rule] || "Allow Multiple",
    scheme_version: Number(r.scheme_version), employee_id: Number(r.employee_id), employee_name: r.employee_name, desig: r.desig || "",
    job_role_id: r.job_role_id, hq: r.hq || "", state: r.state || "", area: r.area || "",
    period: isMonth(r.period_start, r.period_end) ? r.period_start.slice(0, 7) : `${r.period_start}_${r.period_end}`,
    period_label: r.period_label, period_start: r.period_start, period_end: r.period_end,
    method: r.method, target_type: tt ? tt.label : r.target_type || (r.measure !== "V2" ? r.measure : null),
    base_value: num(r.target_value), actual_value: num(r.achieved_value), achievement_pct: num(r.achievement_pct),
    slab_label: r.slab_label, detail: r.detail, reward_desc: r.reward_desc,
    gross_amount: num(r.gross_amount), cap_applied: Number(r.cap_applied) === 1,
    manual_adjustment: num(r.adjustment_amount) || 0, combination_amount: num(r.combination_amount) || 0,
    adjustment_amount: Math.round(((num(r.adjustment_amount) || 0) + (num(r.combination_amount) || 0)) * 100) / 100,
    combination_applied: r.combination_applied, final_amount: num(r.final_amount),
    status, status_code: r.status, current_level: step ? { level_no: Number(step.level_no), level_name: step.level_name } : null,
    over_budget: Number(r.over_budget) === 1, dispute_open: Number(r.dispute_open) === 1 || r.status === "DISPUTED",
    locked: V.LOCKED_CODES.includes(r.status),
    payment_status: pay ? V.PAYOUT_STATUS_LABEL[pay.status] : null, payment_mode: pay ? pay.payment_mode : null,
    pending_days: pending, pending_overdue: pending !== null && maxPendingDays ? pending > maxPendingDays : false,
    submitted_at: r.submitted_at, locked_at: r.locked_at, calculated_at: r.calculated_at, created_at: r.created_at, updated_at: r.updated_at,
  };
};

/**
 * @param q { month | from,to | period(YYYY-MM) , scheme_id, employee_id, status(label), desig, state, category, kind }
 */
const listRows = async (conn, ctx, q = {}, { ids = null } = {}) => {
  const where = ["c.status <> 'VOID'"];
  const params = [];
  if (!ctx.scope.all) { where.push("c.employee_id IN (?)"); params.push(ctx.scope.employeeIds.length ? ctx.scope.employeeIds : [0]); }
  if (ids) { where.push("c.id IN (?)"); params.push(ids.length ? ids : [0]); }
  let start = null; let end = null;
  if (q.from || q.to) {
    start = date(q.from, "From", { allowNull: false }); end = date(q.to, "To", { allowNull: false });
    if (end < start) throw bad("To cannot be before From.");
  } else if (q.month || q.period) {
    const p = monthPeriod(monthKey(q.month || q.period));
    start = p.start; end = p.end;
  }
  if (start) { where.push("c.period_start <= ? AND c.period_end >= ?"); params.push(end, start); }
  if (q.scheme_id) { where.push("c.scheme_id = ?"); params.push(posInt(q.scheme_id, "Scheme")); }
  if (q.employee_id) { where.push("c.employee_id = ?"); params.push(posInt(q.employee_id, "Employee")); }
  if (q.desig) { where.push("jr.name = ?"); params.push(String(q.desig)); }
  if (q.state) { where.push("u.state = ?"); params.push(String(q.state)); }
  if (q.category) { where.push("s.category = ?"); params.push(String(q.category)); }
  if (q.kind) { where.push("s.scheme_kind = ?"); params.push(q.kind === "V1" ? "V1" : "V2"); }
  if (q.status && q.status !== "All") {
    const code = V.CALC_LABEL_TO_CODE[q.status] || q.status;
    where.push("c.status = ?"); params.push(code);
  }
  if (q.statuses) {
    const list = (Array.isArray(q.statuses) ? q.statuses : String(q.statuses).split(",")).map((x) => V.CALC_LABEL_TO_CODE[x] || x);
    where.push("c.status IN (?)"); params.push(list);
  }
  const [rows] = await conn.query(`${SELECT} WHERE ${where.join(" AND ")} ORDER BY c.period_start DESC, c.id DESC LIMIT 5000`, params);
  const payments = await F.payoutByCalc(conn, rows.map((r) => Number(r.id)));
  const settings = await A.getSettings(conn);
  const maxPendingDays = settings.max_pending_days === null || settings.max_pending_days === undefined ? null : Number(settings.max_pending_days);
  let out = rows.map((r) => toApi(r, { payments, maxPendingDays }));
  // the three approval labels share one stored code: filter by label after mapping
  if (q.status && ["Pending Verification", "Verified", "Pending Approval"].includes(q.status)) out = out.filter((c) => c.status === q.status);
  return out;
};

const list = async (req, q) => listRows(db, await context(req), q);

const getOne = async (req, id) => {
  const ctx = await context(req);
  const calcId = posInt(id, "Calculation");
  const [rows] = await db.query(`${SELECT} WHERE c.id = ?`, [calcId]);
  if (!rows[0]) throw notFound("Calculation");
  if (!canSeeEmployee(ctx, rows[0].employee_id)) {
    // an approver may open a record waiting for them even outside their reporting line
    const full = await CM.getCalc(db, calcId);
    const who = await approvals.canAct(db, ctx.access, ctx.userId, full);
    if (!who.ok) throw forbidden("This incentive is outside your scope.");
  }
  const payments = await F.payoutByCalc(db, [calcId]);
  const settings = await A.getSettings(db);
  const maxPendingDays = settings.max_pending_days === null || settings.max_pending_days === undefined ? null : Number(settings.max_pending_days);
  const out = toApi(rows[0], { payments, maxPendingDays });
  const full = await CM.getCalc(db, calcId);
  out.formula = full.formula;
  // View (calculation detail): every source transaction with its voucher / party reference,
  // approval history, adjustments and recalculation snapshots — read-only
  out.sources = await SRC.sourceReferences(db, await CM.listSources(db, calcId, { limit: 2000 }));
  out.history = await A.listHistory(db, calcId);
  out.adjustments = await F.listAdjustments(db, { calculationId: calcId });
  out.snapshots = (await CM.listSnapshots(db, calcId)).map((s) => ({
    id: s.id, run_id: s.run_id, row_version: s.row_version, created_by_name: s.created_by_name, created_at: s.created_at,
    final_amount: Number(s.snapshot.final_amount ?? 0), achieved_value: Number(s.snapshot.achieved_value ?? 0),
  }));
  return out;
};

// ---------------------------------------------------------------- actions
const reload = async (ctx, id) => (await listRows(db, { ...ctx, scope: { all: true } }, {}, { ids: [Number(id)] }))[0];

const levelOf = (calc) => {
  const step = calc.chain[calc.current_step];
  return step ? Number(step.level_no) : null;
};

const act = async (req, id, action) => {
  const ctx = await context(req);
  const calcId = posInt(id, "Calculation");
  if (action === "submit") {
    await approvals.submit(req, calcId);
    return reload(ctx, calcId);
  }
  if (action === "verify" || action === "approve") {
    const calc = await CM.getCalc(db, calcId);
    if (!calc) throw notFound("Calculation");
    if (calc.status !== "IN_APPROVAL") throw conflict("CALCULATION_STATUS", `Cannot ${action}: this incentive is ${V.calcStatusLabel(calc)}.`);
    const lvl = levelOf(calc);
    const isVerify = V.VERIFY_LEVELS.includes(lvl);
    if (action === "verify" && !isVerify) throw conflict("NOT_VERIFICATION_LEVEL", "This incentive is waiting for approval, not verification. Use Approve.");
    if (action === "approve" && isVerify) throw conflict("NOT_APPROVAL_LEVEL", "This incentive is still waiting for verification. Use Verify.");
    await approvals.act(req, calcId, "APPROVE");
    return reload(ctx, calcId);
  }
  const map = { reject: "REJECT", hold: "HOLD", release: "RELEASE" };
  if (!map[action]) throw bad("Unknown action.");
  await approvals.act(req, calcId, map[action]);
  return reload(ctx, calcId);
};

// POST /calculations/batch  { ids:[], action:'verify'|'approve'|'reject'|'hold'|'release'|'submit', reason?, note? }
const batch = async (req) => {
  const b = req.body || {};
  const action = String(b.action || "");
  if (!["verify", "approve", "reject", "hold", "release", "submit"].includes(action)) throw bad("action must be verify, approve, reject, hold, release or submit.");
  const ids = Array.isArray(b.ids) ? [...new Set(b.ids.map(Number))] : [];
  if (!ids.length || ids.some((i) => !Number.isInteger(i) || i <= 0)) throw bad("ids[] required");
  if (ids.length > 200) throw bad("At most 200 records at a time.");
  const results = [];
  for (const id of ids) {
    try {
      const c = await act(req, id, action);
      results.push({ id, ok: true, status: c ? c.status : null });
    } catch (err) {
      if (!err || !err.isIncentiveError) throw err;
      results.push({ id, ok: false, error: err.message, error_type: err.code });
    }
  }
  return { action, results, done: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
};

module.exports = { list, listRows, getOne, act, batch, toApi, SELECT };

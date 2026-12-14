// services/incentive/management/finance.service.js — NEW (Incentive Management, Dec 2026)
// Adjustment, Payout, Reward Management, Budget and Disputes tabs (prototype api.js endpoints),
// on the five new money tables. Rules that are always enforced on the server:
//   * a calculation's own figures are never edited: adjustments add to adjustment_amount, and
//     approval history / payout history are never deleted (decision Part 5);
//   * nobody acts on their own incentive (apply an adjustment, schedule / pay, resolve a dispute);
//   * one non-cancelled payout per calculation (unique active_key) — no duplicate payouts;
//   * an open dispute on an Approved or Payout Scheduled record blocks Schedule and Mark Paid
//     (decision 40); Approved / Payout Scheduled / Paid records stay locked, and an upheld dispute
//     on them creates a Suggested adjustment (decision 29);
//   * each multi-table change runs in one transaction with the rows locked.
const db = require("../../../config/db");
const F = require("../../../models/incentive/management/finance.model");
const CV = require("../../../models/incentive/management/calculation.model");
const CM = require("../../../models/incentive/incentiveCalculation.model");
const A = require("../../../models/incentive/incentiveApproval.model");
const M = require("../../../models/incentive/management/scheme.model");
const V = require("./constants");
const P = require("../periodService");
const notify = require("./notify");
const { r2, withTx, text, money, posInt, date, monthKey, monthPeriod, currentMonth } = require("./common");
const { bad, notFound, conflict, forbidden } = require("../incentiveError");
const { context, requireAny, canSeeEmployee, INC } = require("./access");

const lockCalc = async (conn, id) => {
  const c = await CM.getCalc(conn, Number(id), { lock: true });
  if (!c) throw notFound("Calculation");
  return c;
};
const notSelf = (ctx, employeeId, what) => {
  if (Number(employeeId) === ctx.userId) throw forbidden(`You cannot ${what} your own incentive.`);
};
const scopeFor = (ctx) => (ctx.scope.all ? null : ctx.scope);

// ====================================================================== adjustments
const adjToApi = (a) => ({ ...a, status: V.ADJ_STATUS_LABEL[a.status] || a.status, source: a.source === "ENGINE" ? "engine" : a.source === "DISPUTE" ? "dispute" : "manual", calc_status: a.calc_status });
const listAdjustments = async (req, q = {}) => {
  const ctx = await context(req);
  if (!ctx.management) throw forbidden("You do not have permission to view adjustments.");
  const status = q.status ? Object.keys(V.ADJ_STATUS_LABEL).find((k) => V.ADJ_STATUS_LABEL[k] === q.status) || q.status : null;
  return (await F.listAdjustments(db, { status, calculationId: q.calculation_id ? posInt(q.calculation_id, "Calculation") : null, scope: scopeFor(ctx) })).map(adjToApi);
};
const suggestAdjustment = async (req, calcId) => {
  const ctx = await context(req);
  requireAny(ctx, [INC.ADJUSTMENTS], "Only users with Manage Incentive Adjustments can suggest adjustments.");
  const b = req.body || {};
  const amount = money(b.amount, "Adjustment ₹", { allowNull: false, allowNegative: true });
  if (!amount) throw bad("Non-zero adjustment amount required");
  const reason = text(b.reason, "Reason", { min: 3, max: 255 });
  const note = text(b.note, "Note", { max: 1000 });
  return withTx(async (conn) => {
    const c = await lockCalc(conn, posInt(calcId, "Calculation"));
    if (!canSeeEmployee(ctx, c.employee_id)) throw forbidden("This incentive is outside your scope.");
    if (c.status === "VOID") throw conflict("CALCULATION_STATUS", "Void records cannot be adjusted.");
    const id = await F.insertAdjustment(conn, { calculation_id: c.id, amount, reason, note, source: "MANUAL", created_by: ctx.userId });
    await A.audit(conn, { entityType: "ADJUSTMENT", entityId: id, action: "MGMT_ADJUSTMENT_SUGGESTED", actorId: ctx.userId, detail: { calculation_id: c.id, amount, reason } });
    return adjToApi(await F.getAdjustment(conn, id));
  });
};
const decideAdjustment = async (req, id, decision) => {
  const ctx = await context(req);
  requireAny(ctx, [INC.ADJUSTMENTS], "Only users with Manage Incentive Adjustments can apply or dismiss adjustments.");
  return withTx(async (conn) => {
    const adj = await F.getAdjustment(conn, posInt(id, "Adjustment"), { lock: true });
    if (!adj) throw notFound("Adjustment");
    if (adj.status !== "SUGGESTED") throw conflict("ADJUSTMENT_STATUS", `Adjustment already ${V.ADJ_STATUS_LABEL[adj.status]}`);
    const c = await lockCalc(conn, adj.calculation_id);
    notSelf(ctx, c.employee_id, decision === "apply" ? "apply an adjustment to" : "dismiss an adjustment of");
    if (decision === "dismiss") {
      await F.decideAdjustment(conn, adj.id, "DISMISSED", ctx.userId);
      await A.audit(conn, { entityType: "ADJUSTMENT", entityId: adj.id, action: "MGMT_ADJUSTMENT_DISMISSED", actorId: ctx.userId, detail: { calculation_id: c.id, amount: adj.amount } });
      return { adjustment: adjToApi(await F.getAdjustment(conn, adj.id)) };
    }
    if (c.status === "PAID") throw conflict("CALCULATION_PAID", "Paid records cannot be adjusted — raise a separate correction entry");
    if (c.status === "PAYOUT_SCHEDULED") throw conflict("PAYOUT_SCHEDULED", "A payout is scheduled for this record; cancel it before applying an adjustment, so the payout amount stays correct.");
    const newAdj = r2(Number(c.adjustment_amount || 0) + adj.amount);
    const newFinal = r2(Math.max(0, Number(c.gross_amount) + Number(c.combination_amount || 0) + newAdj));
    if ((await CV.applyAdjustment(conn, c.id, { adjustment_amount: newAdj, final_amount: newFinal }, c.row_version)) !== 1) throw conflict("CALCULATION_CHANGED", "This incentive was changed by someone else. Reload it.");
    await F.decideAdjustment(conn, adj.id, "APPLIED", ctx.userId);
    await CM.insertSnapshot(conn, { calculationId: c.id, runId: null, rowVersion: Number(c.row_version) + 1, snapshot: { event: "ADJUSTMENT_APPLIED", adjustment_id: adj.id, amount: adj.amount, before: { adjustment_amount: c.adjustment_amount, final_amount: c.final_amount }, after: { adjustment_amount: newAdj, final_amount: newFinal } }, actorId: ctx.userId });
    await A.audit(conn, { entityType: "ADJUSTMENT", entityId: adj.id, action: "MGMT_ADJUSTMENT_APPLIED", actorId: ctx.userId, detail: { calculation_id: c.id, amount: adj.amount, final_before: c.final_amount, final_after: newFinal } });
    return { adjustment: adjToApi(await F.getAdjustment(conn, adj.id)), calculation_id: c.id, final_amount: newFinal };
  });
};

// ====================================================================== payouts
const payToApi = (p) => ({ ...p, status: V.PAYOUT_STATUS_LABEL[p.status] || p.status, period: p.period_label });
const listPayouts = async (req, q = {}) => {
  const ctx = await context(req);
  if (!ctx.management) throw forbidden("You do not have permission to view payouts.");
  const status = q.status ? Object.keys(V.PAYOUT_STATUS_LABEL).find((k) => V.PAYOUT_STATUS_LABEL[k] === q.status) || q.status : null;
  const mp = q.month ? monthPeriod(monthKey(q.month)) : null;
  return (await F.listPayouts(db, { status, employeeId: q.employee_id ? posInt(q.employee_id, "Employee") : null, monthStart: mp && mp.start, monthEnd: mp && mp.end, scope: scopeFor(ctx) })).map(payToApi);
};

const schedulePayouts = async (req) => {
  const ctx = await context(req);
  requireAny(ctx, [INC.PAYOUTS], "Only users with Manage Incentive Payouts can schedule payouts.");
  const b = req.body || {};
  const ids = Array.isArray(b.calculation_ids) ? [...new Set(b.calculation_ids.map(Number))] : [];
  if (!ids.length || ids.some((i) => !Number.isInteger(i) || i <= 0)) throw bad("calculation_ids[] required");
  if (ids.length > 200) throw bad("At most 200 records at a time.");
  const mode = b.payment_mode || "Bank Transfer";
  if (!V.PAYMENT_MODES.includes(mode)) throw bad(`Payment mode must be one of: ${V.PAYMENT_MODES.join(", ")}.`);
  const payDate = date(b.payment_date, "Payment date") || P.todayIst();
  const reference = text(b.reference, "Bank reference / UTR", { max: 100 });
  const narration = text(b.narration, "Narration", { max: 255 });
  const results = [];
  for (const id of ids) {
    try {
      const out = await withTx(async (conn) => {
        const c = await lockCalc(conn, id);
        if (!canSeeEmployee(ctx, c.employee_id)) throw forbidden("This incentive is outside your scope.");
        notSelf(ctx, c.employee_id, "schedule a payout for");
        if (c.status !== "APPROVED") throw conflict("CALCULATION_STATUS", `Status is ${V.calcStatusLabel(c)} — only Approved can be scheduled`);
        if (c.dispute_open) throw conflict("DISPUTE_OPEN", "An open dispute blocks scheduling until it is resolved (decision 40).");
        const dup = await F.activePayoutFor(conn, c.id);
        if (dup) throw conflict("DUPLICATE_PAYOUT", `Payment already ${V.PAYOUT_STATUS_LABEL[dup.status].toLowerCase()} (${dup.id}) — duplicates blocked`);
        let payId;
        try {
          payId = await F.insertPayout(conn, { calculation_id: c.id, employee_id: c.employee_id, amount: c.final_amount, payment_mode: mode, payment_date: payDate, reference, narration: narration || `Incentive — ${c.scheme_name} · ${c.period_label}`, scheduled_by: ctx.userId });
        } catch (err) {
          if (err && err.code === "ER_DUP_ENTRY") throw conflict("DUPLICATE_PAYOUT", "A payout for this record already exists — duplicates blocked");
          throw err;
        }
        if ((await CV.setStatusFields(conn, c.id, { status: "PAYOUT_SCHEDULED" }, { fromStatuses: ["APPROVED"] })) !== 1) throw conflict("CALCULATION_CHANGED", "This incentive was changed by someone else. Reload it.");
        await A.audit(conn, { entityType: "PAYOUT", entityId: payId, action: "MGMT_PAYOUT_SCHEDULED", actorId: ctx.userId, detail: { calculation_id: c.id, amount: c.final_amount, mode, payment_date: payDate } });
        return payId;
      });
      results.push({ id, ok: true, payment_id: out });
    } catch (err) {
      if (!err || !err.isIncentiveError) throw err;
      results.push({ id, ok: false, error: err.message, error_type: err.code });
    }
  }
  return { results, done: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
};

const processPayouts = async (req) => {
  const ctx = await context(req);
  requireAny(ctx, [INC.PAYOUTS], "Only users with Manage Incentive Payouts can mark payouts paid.");
  const b = req.body || {};
  const ids = Array.isArray(b.payment_ids) ? [...new Set(b.payment_ids.map(Number))] : [];
  if (!ids.length || ids.some((i) => !Number.isInteger(i) || i <= 0)) throw bad("payment_ids[] required");
  if (ids.length > 200) throw bad("At most 200 payouts at a time.");
  const reference = text(b.reference, "Bank reference / UTR", { max: 100 });
  const results = [];
  for (const pid of ids) {
    try {
      await withTx(async (conn) => {
        const pay = await F.getPayout(conn, pid, { lock: true });
        if (!pay) throw notFound("Payment");
        if (pay.status === "PAID") throw conflict("PAYOUT_STATUS", "Already paid");
        if (pay.status !== "SCHEDULED") throw conflict("PAYOUT_STATUS", `Status is ${V.PAYOUT_STATUS_LABEL[pay.status]}`);
        const c = await lockCalc(conn, pay.calculation_id);
        notSelf(ctx, c.employee_id, "mark the payout of");
        if (c.dispute_open || c.status === "DISPUTED") throw conflict("DISPUTE_OPEN", "An open dispute blocks Mark Paid until it is resolved (decision 40).");
        if (c.status !== "PAYOUT_SCHEDULED") throw conflict("CALCULATION_STATUS", `The record is ${V.calcStatusLabel(c)}, not Payout Scheduled.`);
        const fields = { status: "PAID", paid_by: ctx.userId, paid_at: new Date() };
        if (reference) fields.reference = reference;
        if ((await F.setPayoutStatus(conn, pay.id, ["SCHEDULED"], fields)) !== 1) throw conflict("PAYOUT_CHANGED", "This payout was changed by someone else. Reload it.");
        if ((await CV.setStatusFields(conn, c.id, { status: "PAID" }, { fromStatuses: ["PAYOUT_SCHEDULED"] })) !== 1) throw conflict("CALCULATION_CHANGED", "This incentive was changed by someone else. Reload it.");
        await notify.paid(conn, { employeeId: c.employee_id, calculationId: c.id, schemeCode: c.scheme_code, periodLabel: c.period_label, amount: pay.amount });
        await A.audit(conn, { entityType: "PAYOUT", entityId: pay.id, action: "MGMT_PAYOUT_PAID", actorId: ctx.userId, detail: { calculation_id: c.id, amount: pay.amount, reference: reference || pay.reference } });
      });
      results.push({ id: pid, ok: true, status: "Paid" });
    } catch (err) {
      if (!err || !err.isIncentiveError) throw err;
      results.push({ id: pid, ok: false, error: err.message, error_type: err.code });
    }
  }
  return { results, done: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
};

const payoutAction = async (req, id, action) => {
  const ctx = await context(req);
  requireAny(ctx, [INC.PAYOUTS], "Only users with Manage Incentive Payouts can change payouts.");
  return withTx(async (conn) => {
    const pay = await F.getPayout(conn, posInt(id, "Payment"), { lock: true });
    if (!pay) throw notFound("Payment");
    if (action === "hold") {
      if (pay.status === "PAID") throw conflict("PAYOUT_STATUS", "Paid payments cannot be held");
      if (pay.status !== "SCHEDULED") throw conflict("PAYOUT_STATUS", `Status is ${V.PAYOUT_STATUS_LABEL[pay.status]}`);
      await F.setPayoutStatus(conn, pay.id, ["SCHEDULED"], { status: "ON_HOLD" });
    } else if (action === "release") {
      if (pay.status !== "ON_HOLD") throw conflict("PAYOUT_STATUS", "Not on hold");
      await F.setPayoutStatus(conn, pay.id, ["ON_HOLD"], { status: "SCHEDULED" });
    } else if (action === "cancel") {
      if (pay.status === "PAID") throw conflict("PAYOUT_STATUS", "Paid payments cannot be cancelled — raise reversal");
      if (pay.status === "CANCELLED") throw conflict("PAYOUT_STATUS", "Already cancelled");
      await lockCalc(conn, pay.calculation_id);
      await F.setPayoutStatus(conn, pay.id, ["SCHEDULED", "ON_HOLD"], { status: "CANCELLED", active_key: null, cancelled_by: ctx.userId, cancelled_at: new Date() });
      await CV.setStatusFields(conn, pay.calculation_id, { status: "APPROVED" }, { fromStatuses: ["PAYOUT_SCHEDULED"] });
    } else throw bad("Unknown payout action.");
    await A.audit(conn, { entityType: "PAYOUT", entityId: pay.id, action: `MGMT_PAYOUT_${action.toUpperCase()}`, actorId: ctx.userId, detail: { calculation_id: pay.calculation_id } });
    return payToApi(await F.getPayout(conn, pay.id));
  });
};

// ====================================================================== rewards
const rwdToApi = (r) => ({ ...r, status: V.REWARD_STATUS_LABEL[r.status] || r.status, period: r.period_start && r.period_end ? (r.period_start.slice(8) === "01" && monthPeriod(r.period_start.slice(0, 7)).end === r.period_end ? r.period_start.slice(0, 7) : `${r.period_start} → ${r.period_end}`) : "" });
const listRewards = async (req, q = {}) => {
  const ctx = await context(req);
  const status = q.status ? Object.keys(V.REWARD_STATUS_LABEL).find((k) => V.REWARD_STATUS_LABEL[k] === q.status) || q.status : null;
  // without an Incentives code: own rewards only (prototype rule; decision 30)
  const scope = ctx.management ? scopeFor(ctx) : { employeeIds: [ctx.userId] };
  return (await F.listRewards(db, { status, employeeId: q.employee_id ? posInt(q.employee_id, "Employee") : null, scope })).map(rwdToApi);
};
const setRewardStatus = async (req, id) => {
  const ctx = await context(req);
  requireAny(ctx, [INC.REWARDS], "Only users with Manage Incentive Rewards can update reward status.");
  const label = (req.body || {}).status;
  const code = Object.keys(V.REWARD_STATUS_LABEL).find((k) => V.REWARD_STATUS_LABEL[k] === label);
  if (!code) throw bad("status must be Unlocked, Delivered or Cancelled");
  return withTx(async (conn) => {
    const r = await F.getReward(conn, posInt(id, "Reward"), { lock: true });
    if (!r) throw notFound("Reward");
    notSelf(ctx, r.employee_id, "update the reward of");
    await F.setRewardStatus(conn, r.id, code, ctx.userId);
    await A.audit(conn, { entityType: "REWARD", entityId: r.id, action: `MGMT_REWARD_${code}`, actorId: ctx.userId, detail: { from: r.status, to: code, reward: r.reward_details } });
    return rwdToApi(await F.getReward(conn, r.id));
  });
};

// ====================================================================== budget
const SCOPE_LABEL = { MONTHLY: "monthly", SEASONAL: "seasonal", SCHEME: "scheme" };
const budgetUsed = async (conn, b) => {
  if (b.scope === "MONTHLY") {
    const p = monthPeriod(b.budget_key);
    const [[r]] = await conn.query("SELECT COALESCE(SUM(final_amount), 0) AS t FROM incentive_calculations WHERE period_start = ? AND period_end = ? AND status <> 'VOID'", [p.start, p.end]);
    return Number(r.t) || 0;
  }
  if (b.scope === "SCHEME") {
    const s = await M.getSchemeByCode(conn, b.budget_key);
    if (!s) return 0;
    const [[r]] = await conn.query("SELECT COALESCE(SUM(final_amount), 0) AS t FROM incentive_calculations WHERE scheme_id = ? AND status <> 'VOID'", [s.id]);
    return Number(r.t) || 0;
  }
  // SEASONAL: calculations of seasonal schemes carrying that season label
  const [[r]] = await conn.query(
    `SELECT COALESCE(SUM(c.final_amount), 0) AS t FROM incentive_calculations c INNER JOIN incentive_schemes s ON s.id = c.scheme_id
      WHERE s.is_seasonal = 1 AND s.season_label = ? AND c.status <> 'VOID'`, [b.budget_key]);
  return Number(r.t) || 0;
};
const getBudget = async (req, q = {}) => {
  const ctx = await context(req);
  if (!ctx.management) throw forbidden("You do not have permission to view budgets.");
  const month = q.month ? monthKey(q.month) : currentMonth();
  const all = await F.listBudgets(db);
  const rows = [];
  for (const b of all) {
    const used = await budgetUsed(db, b);
    rows.push({ id: b.id, scope: SCOPE_LABEL[b.scope], key: b.budget_key, amount: b.amount, label: b.label || "", used: r2(used), balance: r2(b.amount - used), utilization_pct: b.amount > 0 ? r2((used / b.amount) * 100) : null, set_by_name: b.set_by_name, set_at: b.set_at });
  }
  const [seasons] = await db.query("SELECT DISTINCT season_label FROM incentive_schemes WHERE is_seasonal = 1 AND status = 'ACTIVE' AND season_label IS NOT NULL ORDER BY season_label");
  const mp = monthPeriod(month);
  const [[usage]] = await db.query("SELECT COALESCE(SUM(final_amount), 0) AS t FROM incentive_calculations WHERE period_start = ? AND period_end = ? AND status <> 'VOID'", [mp.start, mp.end]);
  return {
    month, season: seasons[0] ? seasons[0].season_label : null, seasons: seasons.map((s) => s.season_label),
    monthly: rows.filter((r) => r.scope === "monthly"), seasonal: rows.filter((r) => r.scope === "seasonal"), scheme: rows.filter((r) => r.scope === "scheme"),
    monthly_usage: r2(Number(usage.t) || 0),
  };
};
const setBudget = async (req) => {
  const ctx = await context(req);
  requireAny(ctx, [INC.BUDGET], "Only users with Manage Incentive Budget can set budgets.");
  const b = req.body || {};
  const scope = V.BUDGET_SCOPES[b.scope];
  if (!scope) throw bad("scope must be monthly | seasonal | scheme");
  const amount = money(b.amount, "Budget ₹", { allowNull: false });
  const label = text(b.label, "Label", { max: 100 });
  let key = text(b.key, "Key", { required: true, max: 60 });
  return withTx(async (conn) => {
    if (scope === "MONTHLY") key = monthKey(key, "Key (monthly budgets use YYYY-MM, e.g. 2026-11)");
    if (scope === "SCHEME" && !(await M.getSchemeByCode(conn, key))) throw bad(`Key must be an existing scheme code (e.g. INC-00001); "${key}" was not found.`);
    await F.upsertBudget(conn, { scope, key, amount, label, set_by: ctx.userId });
    await A.audit(conn, { entityType: "BUDGET", action: "MGMT_BUDGET_SET", actorId: ctx.userId, detail: { scope, key, amount, label } });
    return { scope: b.scope, key, amount, label: label || "" };
  });
};

// ====================================================================== disputes
const dspToApi = (d) => ({ ...d, status: V.DISPUTE_STATUS_LABEL[d.status] || d.status, period: d.period_label, created_at: d.raised_at });
const listDisputes = async (req, q = {}) => {
  const ctx = await context(req);
  const status = q.status ? Object.keys(V.DISPUTE_STATUS_LABEL).find((k) => V.DISPUTE_STATUS_LABEL[k] === q.status) || q.status : null;
  // management: their scope; everyone else: their own disputes and their team's (decision 30).
  // Dispute resolvers (Resolve Incentive Disputes, decision 45) are notified of every dispute, so
  // they see every dispute — otherwise they could not resolve the ones outside their own team.
  const scope = ctx.has(INC.RESOLVE_DISPUTES) ? { all: true } : ctx.management ? scopeFor(ctx) : ctx.scope;
  return (await F.listDisputes(db, { status, scope })).map(dspToApi);
};
const raiseDispute = async (req) => {
  const ctx = await context(req);
  const b = req.body || {};
  const calcId = posInt(b.calculation_id, "calculation_id");
  const reason = b.reason;
  if (!V.DISPUTE_REASONS.includes(reason)) throw bad(`Reason must be one of: ${V.DISPUTE_REASONS.join(", ")}.`);
  const details = text(b.details, "Details", { max: 2000 });
  return withTx(async (conn) => {
    const c = await lockCalc(conn, calcId);
    // employees raise their own; managers for their team; SEE_ALL / Admin for anyone
    if (!canSeeEmployee(ctx, c.employee_id)) throw forbidden("You can only raise disputes for your own or your team’s records");
    if (c.status === "VOID") throw conflict("CALCULATION_STATUS", "Void records cannot be disputed.");
    const open = await F.openDisputeFor(conn, c.id);
    if (open) throw conflict("DISPUTE_EXISTS", `An open dispute already exists for this record (${open})`);
    let id;
    try {
      id = await F.insertDispute(conn, { calculation_id: c.id, employee_id: c.employee_id, amount: c.final_amount, from_status: c.status, reason, details, raised_by: ctx.userId });
    } catch (err) {
      if (err && err.code === "ER_DUP_ENTRY") throw conflict("DISPUTE_EXISTS", "An open dispute already exists for this record");
      throw err;
    }
    if (V.LOCKED_CODES.includes(c.status)) {
      // locked records keep their status and figures (decision 29); the badge + payout block come from dispute_open
      await CV.setStatusFields(conn, c.id, { dispute_open: 1 });
    } else {
      await CV.setStatusFields(conn, c.id, { status: "DISPUTED", status_before_dispute: c.status, dispute_open: 1 });
    }
    await notify.disputeRaised(conn, { disputeId: id, employeeId: c.employee_id, employeeName: c.employee_name, schemeCode: c.scheme_code, periodLabel: c.period_label, reason });
    await A.audit(conn, { entityType: "DISPUTE", entityId: id, action: "MGMT_DISPUTE_RAISED", actorId: ctx.userId, detail: { calculation_id: c.id, from_status: c.status, reason } });
    return dspToApi(await F.getDispute(conn, id));
  });
};
const resolveDispute = async (req, id) => {
  const ctx = await context(req);
  requireAny(ctx, [INC.RESOLVE_DISPUTES], "Only users with Resolve Incentive Disputes can resolve disputes.");
  const b = req.body || {};
  const outcome = b.outcome === "upheld" ? "upheld" : b.outcome === "rejected" ? "rejected" : null;
  if (!outcome) throw bad("outcome must be upheld or rejected");
  const resolution = text(b.resolution, "Resolution note", { min: 3, max: 1000 });
  return withTx(async (conn) => {
    const d = await F.getDispute(conn, posInt(id, "Dispute"), { lock: true });
    if (!d) throw notFound("Dispute");
    if (d.status !== "OPEN") throw conflict("DISPUTE_STATUS", `Dispute already ${V.DISPUTE_STATUS_LABEL[d.status]}`);
    const c = await lockCalc(conn, d.calculation_id);
    notSelf(ctx, c.employee_id, "resolve a dispute on");
    let adjustmentId = null;
    if (V.LOCKED_CODES.includes(c.status)) {
      if (outcome === "upheld") {
        // decision 29: a locked record is never reopened — the correction is a Suggested adjustment
        const amount = money(b.adjustment_amount, "Adjustment ₹ (for an approved, scheduled or paid record)", { allowNull: false, allowNegative: true });
        if (!amount) throw bad("Upholding a dispute on an Approved, Payout Scheduled or Paid record needs a non-zero adjustment amount; the record itself stays locked.");
        adjustmentId = await F.insertAdjustment(conn, { calculation_id: c.id, amount, reason: `Dispute ${d.id} upheld`, note: resolution, source: "DISPUTE", dispute_id: d.id, created_by: ctx.userId });
      }
      await CV.setStatusFields(conn, c.id, { dispute_open: 0 });
    } else if (c.status === "DISPUTED") {
      if (outcome === "upheld") {
        // prototype: back to Provisional for correction (recalculate / adjust, then submit again)
        await CV.setStatusFields(conn, c.id, { status: "CALCULATED", current_step: null, chain_json: null, threshold_exception: 0, status_before_dispute: null, dispute_open: 0 }, { fromStatuses: ["DISPUTED"] });
      } else {
        const back = d.from_status && d.from_status !== "DISPUTED" ? d.from_status : (c.status_before_dispute || "CALCULATED");
        await CV.setStatusFields(conn, c.id, { status: back, status_before_dispute: null, dispute_open: 0 }, { fromStatuses: ["DISPUTED"] });
      }
    } else {
      await CV.setStatusFields(conn, c.id, { dispute_open: 0 });
    }
    await F.resolveDispute(conn, d.id, { status: outcome === "upheld" ? "UPHELD" : "REJECTED", resolution, actorId: ctx.userId });
    await notify.markDisputeNoticesRead(conn, d.id);
    await A.audit(conn, { entityType: "DISPUTE", entityId: d.id, action: `MGMT_DISPUTE_${outcome.toUpperCase()}`, actorId: ctx.userId, detail: { calculation_id: c.id, record_status: c.status, resolution, adjustment_id: adjustmentId } });
    return { ...dspToApi(await F.getDispute(conn, d.id)), adjustment_id: adjustmentId };
  });
};

module.exports = {
  listAdjustments, suggestAdjustment, decideAdjustment, listPayouts, schedulePayouts, processPayouts, payoutAction,
  listRewards, setRewardStatus, getBudget, setBudget, listDisputes, raiseDispute, resolveDispute,
};

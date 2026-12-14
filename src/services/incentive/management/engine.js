// services/incentive/management/engine.js — NEW (Incentive Management, Dec 2026)
// The Calculation tab's "Run Engine" (prototype POST /calculate):
//   for each chosen scheme -> its period (from its frequency) -> assigned employees -> target and
//   achievement from your real tables -> the scheme's method -> one row per employee and period.
// Then the period-wide step (prototype finalizePeriod): combination rules, Settings caps and the
// monthly budget flag. Batch 1 schemes in the list are calculated by the Batch 1 engine, unchanged.
//
// Safety:
//   * each scheme runs in ONE database transaction with its row locked (SELECT ... FOR UPDATE):
//     two runs of a scheme never interleave; UNIQUE(scheme, employee, period) stops duplicates;
//   * Approved / Payout Scheduled / Paid / Disputed / In-approval rows are never changed. When the
//     new figure differs by Rs 1 or more from a locked record, ONE suggested adjustment is kept for
//     the difference (prototype) — the record itself stays as it is;
//   * every written row keeps its source transactions (incentive_calc_sources) and a snapshot.
const db = require("../../../config/db");
const M = require("../../../models/incentive/management/scheme.model");
const CM = require("../../../models/incentive/incentiveCalculation.model");
const CV = require("../../../models/incentive/management/calculation.model");
const F = require("../../../models/incentive/management/finance.model");
const SRC = require("../../../models/incentive/incentiveSource.model");
const SV = require("../../../models/incentive/management/source.model");
const A = require("../../../models/incentive/incentiveApproval.model");
const batch1Engine = require("../calculationEngine");
const P = require("../periodService");
const V = require("./constants");
const R = require("./targetResolver");
const { compute } = require("./methods");
const { r2, r3, withTx, monthKey, currentMonth, periodForScheme, quarterPeriod, yearPeriod, monthPeriod, date } = require("./common");
const { context, requireAny, reportsOf, INC } = require("./access");
const settingsService = require("../settingsService");
const { bad, conflict } = require("../incentiveError");

const UNIT_LABEL = { visits: "verified visit(s)", distributors: "stage-qualified distributor(s)", orders: "qualifying sales invoice(s)", abs: "confirmed ABS booking(s)", packets: "ABS packet(s)" };

// ------------------------------------------------------------------ one employee (no writes)
const evaluate = async (conn, { scheme, version, employee, period, sessionOffset }) => {
  const conf = version.config || {};
  const cfg = conf.cfg || {};
  const method = version.method_v2;
  const ctx = { scheme, cfg, mapping: { cropIds: conf.crop_ids || [], itemIds: conf.item_ids || [] }, period, sessionOffset };
  const emp = Number(employee.id);
  let rows = [];
  const warnings = [];
  const notes = [];
  const input = { cfg, slabs: conf.slabs || [], milestones: conf.milestones || [] };
  let primaryType = cfg.target_type || cfg.team_target_type || (cfg.weights && cfg.weights[0] && cfg.weights[0].target_type) || (conf.target_types && conf.target_types[0]) || null;

  if (V.methodById(method).target) {
    const r = await R.resolve(conn, cfg.target_type, emp, ctx);
    input.primary = { label: r.label, target: r.target.value, actual: r.actual.value };
    rows = r.actual.rows; warnings.push(...r.actual.warnings); notes.push(...r.target.notes);
  } else if (method === "weighted") {
    input.weighted = [];
    for (const w of cfg.weights || []) {
      const r = await R.resolve(conn, w.target_type, emp, ctx);
      input.weighted.push({ label: r.label, target: r.target.value, actual: r.actual.value, weight: w.weight });
      rows = rows.concat(r.actual.rows); warnings.push(...r.actual.warnings); notes.push(...r.target.notes.map((x) => `${r.label}: ${x}`));
    }
  } else if (method === "team") {
    const reports = await reportsOf(emp);
    let base = 0; let actual = 0;
    for (const rid of reports) {
      const r = await R.resolve(conn, cfg.team_target_type, rid, ctx);
      if (r.target.value !== null && r.target.value > 0) { base += r.target.value; actual += r.actual.value; rows = rows.concat(r.actual.rows); }
    }
    input.team = { label: (V.ttByCode(cfg.team_target_type) || {}).label || cfg.team_target_type, base: r3(base), actual: r3(actual), members: reports.length };
    primaryType = cfg.team_target_type;
  } else if (method === "per-unit") {
    const ids = [emp];
    if (cfg.unit === "visits") {
      const v = await SV.visitRows(conn, { employeeIds: ids, start: period.start, end: period.end, sessionOffset, purposes: cfg.purpose ? [cfg.purpose] : [], minDurationSeconds: cfg.min_duration === null || cfg.min_duration === undefined ? null : Math.round(Number(cfg.min_duration) * 60), requireLocation: !!cfg.require_gps, maxPerParty: cfg.max_per_party || null });
      rows = v.rows;
      if (cfg.require_gps) notes.push("Require GPS: counts only visits with a captured latitude and longitude (no GPS-verified flag exists).");
    } else if (cfg.unit === "distributors") {
      rows = await SV.distributorStageRows(conn, { employeeIds: ids, start: period.start, end: period.end, sessionOffset, stages: cfg.count_stages || [] });
    } else if (cfg.unit === "orders") {
      rows = (await SRC.salesRows(conn, { employeeIds: ids, start: period.start, end: period.end, basis: "AMOUNT" })).map((x) => ({ ...x, value: 1, note: "qualifying sales invoice" }));
    } else {
      rows = await SV.absRows(conn, { employeeIds: ids, start: period.start, end: period.end, statuses: cfg.statuses, cropIds: cfg.crop_id ? [cfg.crop_id] : [], basis: cfg.unit === "packets" ? "packets" : "count" });
    }
    input.count = r3(rows.reduce((a, x) => a + x.value * x.sign, 0));
    input.unitLabel = UNIT_LABEL[cfg.unit];
  } else if (method === "milestone") {
    rows = await SV.absRows(conn, { employeeIds: [emp], start: period.start, end: period.end, cropIds: cfg.crop_id ? [cfg.crop_id] : [], basis: cfg.basis || "count" });
    input.milestoneValue = r3(rows.reduce((a, x) => a + x.value, 0));
  }

  const res = compute(method, input);
  let gross = res.amount;
  let capApplied = false;
  if (scheme.max_per_employee && gross > scheme.max_per_employee) {
    res.steps.push(`Scheme max per employee ₹${scheme.max_per_employee} applied: ${gross} → ${scheme.max_per_employee}`);
    gross = r2(scheme.max_per_employee);
    capApplied = true;
  }
  const formula = {
    formula_version: V.FORMULA_VERSION,
    scheme: { id: scheme.id, code: scheme.scheme_code, name: scheme.name, version: version.version, method, frequency: scheme.frequency },
    period: { start: period.start, end: period.end, label: period.label, closed_when_calculated: period.closed },
    inputs: { primary: input.primary || null, weighted: input.weighted || null, team: input.team || null, count: input.count === undefined ? null : input.count, milestone_value: input.milestoneValue === undefined ? null : input.milestoneValue },
    config: { cfg, slabs: input.slabs, milestones: input.milestones, crop_ids: ctx.mapping.cropIds, item_ids: ctx.mapping.itemIds },
    result: { amount_before_cap: res.amount, gross, cap_applied: capApplied, no_target: res.no_target, slab: res.slab_label, reward: res.reward },
    steps: res.steps, notes, warnings,
  };
  return {
    calc: {
      scheme_id: scheme.id, scheme_version: version.version, employee_id: emp, period_start: period.start, period_end: period.end, period_label: period.label,
      method, target_type: primaryType, target_value: res.base_value === null ? null : r3(res.base_value), achieved_value: r3(res.actual_value || 0),
      achievement_pct: res.achievement_pct, slab_label: res.slab_label, detail: res.detail, reward_desc: res.reward, gross_amount: r2(gross), cap_applied: capApplied, formula,
    },
    sources: rows, reward: res.reward, warnings,
  };
};

// ------------------------------------------------------------------ one Incentive Management scheme (its own transaction)
const runManagedScheme = async (actorId, schemeId, ref) => withTx(async (conn) => {
  const scheme = await M.getScheme(conn, schemeId, { lock: true });
  if (!scheme) throw bad("Scheme not found.");
  if (!["ACTIVE", "CLOSED"].includes(scheme.status)) throw conflict("SCHEME_STATUS", `${scheme.scheme_code} is ${V.SCHEME_STATUS_LABEL[scheme.status]}; only Active schemes (or Closed ones, for past periods) can be calculated.`);
  const version = await M.getVersion(conn, scheme.id, scheme.current_version);
  if (!version || version.method !== "V2") throw conflict("SCHEME_NO_RULE", `${scheme.scheme_code} has no Incentive Management calculation rule.`);
  const period = periodForScheme(scheme, ref);
  if (period.start > P.todayIst()) throw bad(`${scheme.scheme_code}: ${period.label} has not started yet.`);
  if (scheme.status === "CLOSED" && !period.closed) throw conflict("SCHEME_STATUS", `${scheme.scheme_code} is Closed; only past periods can be calculated.`);
  const sessionOffset = await P.sessionOffsetMinutes(conn);
  const runId = await CM.insertRun(conn, { scheme_id: scheme.id, scheme_version: version.version, period_start: period.start, period_end: period.end, period_label: period.label, run_by: actorId });
  const employees = await M.assignedEmployees(conn, scheme.id, period.start, period.end);
  const counts = { employees: employees.length, created: 0, updated: 0, unchanged: 0, adjusted: 0 };
  const results = [];
  const warnings = [];
  for (const employee of employees) {
    const existing = await CM.findCalcForUpdate(conn, { schemeId: scheme.id, employeeId: employee.id, start: period.start, end: period.end });
    const ev = await evaluate(conn, { scheme, version, employee, period, sessionOffset });
    ev.warnings.forEach((w) => warnings.push(`${employee.name}: ${w}`));
    if (existing && !V.RECALCULABLE.includes(existing.status)) {
      // never overwrite a locked / in-approval record — suggest an adjustment for the difference
      const fig = await CV.lockedFigures(conn, existing.id);
      const delta = r2(ev.calc.gross_amount - fig.final_amount);
      const open = await F.openEngineSuggestion(conn, existing.id);
      const note = `System recomputed ₹${ev.calc.gross_amount.toFixed(2)} vs locked ₹${fig.final_amount.toFixed(2)} (run ${runId}). Authorized adjustment required — original untouched.`;
      if (Math.abs(delta) >= 1) {
        if (open) await F.updateSuggestion(conn, open.id, delta, note);
        else await F.insertAdjustment(conn, { calculation_id: existing.id, amount: delta, reason: "Recalc variance vs locked record", note, source: "ENGINE", created_by: actorId });
        counts.adjusted += 1;
      } else counts.unchanged += 1;
      results.push({ employee_id: Number(employee.id), skippedLocked: true, existing_id: Number(existing.id), status: existing.status });
      continue;
    }
    ev.calc.last_run_id = runId;
    ev.calc.calculated_by = actorId;
    let calcId; let rowVersion;
    if (existing) {
      if ((await CV.updateCalc(conn, existing.id, ev.calc, existing.row_version)) !== 1) throw conflict("CALCULATION_CHANGED", "A calculation changed during the run. Run it again.");
      calcId = Number(existing.id); rowVersion = Number(existing.row_version) + 1; counts.updated += 1;
    } else {
      calcId = await CV.insertCalc(conn, ev.calc); rowVersion = 1; counts.created += 1;
    }
    await CM.replaceSources(conn, calcId, ev.sources);
    await CM.insertSnapshot(conn, { calculationId: calcId, runId, rowVersion, snapshot: { ...ev.calc, status: "CALCULATED", sources_count: ev.sources.length }, actorId });
    // milestone rewards (Reward Management): one per calculation, updated while still Unlocked
    if (ev.reward) {
      const existingReward = await F.rewardForCalc(conn, calcId);
      const rw = { calculation_id: calcId, employee_id: Number(employee.id), scheme_id: scheme.id, period_start: period.start, period_end: period.end, milestone_value: ev.calc.achieved_value, reward_type: scheme.reward_type || "Gift", reward_details: ev.reward };
      if (!existingReward) await F.insertReward(conn, rw);
      else if (existingReward.status === "UNLOCKED") await F.updateUnlockedReward(conn, existingReward.id, rw);
    } else {
      const existingReward = await F.rewardForCalc(conn, calcId);
      if (existingReward && existingReward.status === "UNLOCKED") warnings.push(`${employee.name}: a reward is unlocked but the milestone is no longer reached — review it in Reward Management.`);
    }
    results.push({ employee_id: Number(employee.id), calculation_id: calcId, amount: ev.calc.gross_amount, pct: ev.calc.achievement_pct });
  }
  const message = `created ${counts.created}, updated ${counts.updated}, locked-skipped ${counts.unchanged}, adjustment-suggestions ${counts.adjusted}`;
  await CM.finishRun(conn, runId, { status: "COMPLETED", employees_total: counts.employees, created_count: counts.created, updated_count: counts.updated, skipped_locked: counts.unchanged + counts.adjusted, message });
  await A.audit(conn, { entityType: "SCHEME", entityId: scheme.id, action: "MGMT_CALCULATE", actorId, detail: { run_id: runId, period, ...counts } });
  return { runId, scheme: scheme.id, code: scheme.scheme_code, name: scheme.name, kind: "V2", period: period.key, period_label: period.label, period_start: period.start, period_end: period.end, ...counts, warnings, results };
}, { checkEnabled: false });

// ------------------------------------------------------------------ period-wide step (prototype finalizePeriod)
const finalizePeriod = async (actorId, { start, end }) => withTx(async (conn) => {
  const calcs = await CV.periodCalcs(conn, { start, end });
  const settings = await A.getSettings(conn);
  const notes = [];
  const editable = (c) => V.RECALCULABLE.includes(c.status);
  const byEmp = new Map();
  for (const c of calcs) { if (!byEmp.has(c.employee_id)) byEmp.set(c.employee_id, []); byEmp.get(c.employee_id).push(c); }
  // start from the method figures (combination recomputed every run, adjustments kept)
  for (const c of calcs) if (editable(c)) { c.combination_amount = 0; c.combination_applied = null; c.final_amount = r2(Math.max(0, c.gross_amount + c.adjustment_amount)); c.touched = true; }
  const reduce = (c, reason) => {
    if (!editable(c)) return; // locked records are never reduced
    c.combination_amount = -c.gross_amount; c.combination_applied = reason; c.final_amount = r2(Math.max(0, c.adjustment_amount)); c.touched = true;
    notes.push(`${c.employee_id} · ${c.scheme_name}: ${reason}`);
  };
  for (const [empId, rows] of byEmp) {
    const order = rows.slice().sort((a, b) => a.priority - b.priority);
    // Restrict Duplicate: same category + target type once — keep the higher amount
    for (const target of rows) {
      if (target.combination_rule !== "RESTRICT_DUPLICATE" || target.combination_applied) continue;
      const dupes = order.filter((r) => r.id !== target.id && !r.combination_applied && r.category === target.category && String(r.target_type) === String(target.target_type));
      for (const d of dupes) { const drop = target.gross_amount >= d.gross_amount ? d : target; reduce(drop, "Duplicate — combination rule (kept higher)"); }
    }
    // Highest Only: a single best award for the employee
    if (order.some((r) => r.combination_rule === "HIGHEST_ONLY")) {
      let best = order[0];
      for (const r of order) if (r.final_amount > best.final_amount) best = r;
      for (const r of order) if (r.id !== best.id && r.final_amount > 0) reduce(r, `Highest-only combination rule (kept ₹${best.final_amount.toFixed(2)})`);
    }
    // Priority-Based: the lowest priority number wins among Priority-Based schemes
    if (order.some((r) => r.combination_rule === "PRIORITY_BASED")) {
      const winner = order.find((r) => r.final_amount > 0);
      for (const r of order) if (winner && r.id !== winner.id && r.combination_rule === "PRIORITY_BASED" && r.final_amount > 0) reduce(r, `Priority-based combination rule (scheme ₹${winner.gross_amount.toFixed(2)} won)`);
    }
    // Settings caps (prototype: the smaller of Max combined / month and Max per employee / month)
    const caps = [Number(settings.max_combined_month) || 0, Number(settings.max_per_employee_month) || 0].filter((x) => x > 0);
    if (caps.length) {
      const cap = Math.min(...caps);
      const total = order.reduce((a, r) => a + r.final_amount, 0);
      if (total > cap) {
        const fixedPart = order.filter((r) => !editable(r)).reduce((a, r) => a + r.final_amount, 0);
        const flexible = order.filter(editable);
        const flexTotal = flexible.reduce((a, r) => a + r.final_amount, 0);
        const room = Math.max(0, cap - fixedPart);
        const scale = flexTotal > 0 ? Math.min(1, room / flexTotal) : 1;
        for (const r of flexible) {
          const after = r2(r.final_amount * scale);
          r.combination_amount = r2(r.combination_amount + (after - r.final_amount));
          r.combination_applied = `Cap ₹${cap.toLocaleString("en-IN")} (scaled ×${scale.toFixed(3)})`;
          r.final_amount = after; r.touched = true;
        }
        notes.push(`${empId}: combined ₹${total.toFixed(2)} → capped ₹${cap.toFixed(2)}`);
      }
    }
  }
  for (const c of calcs) if (c.touched) await CV.setCombination(conn, c.id, { combination_amount: r2(c.combination_amount), combination_applied: c.combination_applied, final_amount: c.final_amount });
  // budget validation: a calendar-month period is checked against its monthly budget
  const isMonth = start.slice(8) === "01" && monthPeriod(start.slice(0, 7)).end === end;
  if (isMonth) {
    const budget = await F.getBudget(conn, "MONTHLY", start.slice(0, 7));
    const total = calcs.reduce((a, c) => a + c.final_amount, 0);
    const ids = calcs.filter(editable).map((c) => c.id);
    if (budget && total > budget.amount) {
      await CV.setOverBudget(conn, ids, true);
      notes.push(`Period budget ₹${budget.amount.toFixed(2)} exceeded by ₹${(total - budget.amount).toFixed(2)} — final approval needs Admin / Super Admin`);
    } else await CV.setOverBudget(conn, ids, false);
  }
  for (const b of await F.listBudgets(conn, "SCHEME")) {
    const s = await M.getSchemeByCode(conn, b.budget_key);
    if (!s) continue;
    const t = calcs.filter((c) => c.scheme_id === s.id).reduce((a, c) => a + c.final_amount, 0);
    if (t > b.amount) notes.push(`Scheme budget exceeded: ${b.budget_key} ₹${t.toFixed(2)} > ₹${b.amount.toFixed(2)}`);
  }
  if (notes.length) await A.audit(conn, { entityType: "PERIOD", action: "MGMT_FINALIZE", actorId, detail: { start, end, notes } });
  return notes;
}, { checkEnabled: false });

// ------------------------------------------------------------------ POST /calculate
const pad = (x) => String(x).padStart(2, "0");
const runCalculation = async (req) => {
  await settingsService.assertEnabled();
  const ctx = await context(req);
  requireAny(ctx, [INC.RUN], "Only users with Run Incentive Calculation can run the calculation engine.");
  const b = req.body || {};
  const from = date(b.from, "From");
  const to = date(b.to, "To");
  if ((from && !to) || (!from && to)) throw bad("Give both From and To, or a month.");
  if (from && to < from) throw bad("To cannot be before From.");
  const month = from ? to.slice(0, 7) : monthKey(b.month || currentMonth());
  let ids = Array.isArray(b.scheme_ids) ? [...new Set(b.scheme_ids.map(Number))] : [];
  if (ids.some((x) => !Number.isInteger(x) || x <= 0)) throw bad("scheme_ids must be a list of scheme ids.");
  if (!ids.length) {
    const [rows] = await db.query("SELECT id FROM incentive_schemes WHERE status = 'ACTIVE' ORDER BY id");
    ids = rows.map((r) => Number(r.id));
  }
  if (!ids.length) throw bad("No Active schemes to calculate. Publish and activate a scheme first.");
  const runs = [];
  const periods = new Map();
  for (const id of ids) {
    const s = await M.getScheme(db, id);
    if (!s) { runs.push({ scheme: id, error: "Scheme not found" }); continue; }
    try {
      if (s.scheme_kind === "V2") {
        const r = await runManagedScheme(ctx.userId, s.id, from ? to : month);
        periods.set(`${r.period_start}_${r.period_end}`, { start: r.period_start, end: r.period_end });
        runs.push(r);
      } else {
        // Batch 1 scheme: the Batch 1 engine, unchanged; period key from the chosen month
        const [y, m] = month.split("-").map(Number);
        let key = null;
        if (s.period_type === "MONTHLY") key = month;
        else if (s.period_type === "QUARTERLY") key = quarterPeriod(y, m).key;
        else if (s.period_type === "FINANCIAL_YEAR") key = yearPeriod(y, m).key;
        if (!key) { runs.push({ scheme: s.id, code: s.scheme_code, name: s.name, kind: "V1", error: "Crop-season / custom Batch 1 schemes are calculated from their own period list (previous Calculation page)." }); continue; }
        const r = await batch1Engine.runScheme(req, s.id, { period_key: key });
        runs.push({ runId: r.run_id, scheme: s.id, code: s.scheme_code, name: s.name, kind: "V1", period: r.period.key, period_label: r.period.label, employees: r.employees_total, created: r.created_count, updated: r.updated_count, unchanged: r.skipped_locked, adjusted: 0 });
      }
    } catch (err) {
      if (!err || !err.isIncentiveError) throw err;
      runs.push({ scheme: s.id, code: s.scheme_code, name: s.name, kind: s.scheme_kind, error: err.message });
    }
  }
  const budgetNotes = [];
  for (const p of periods.values()) budgetNotes.push(...(await finalizePeriod(ctx.userId, p)));
  const [y, m] = month.split("-").map(Number);
  return { period: month, label: from ? `${from} → ${to}` : `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m - 1]} ${y}`, runs, budget_notes: budgetNotes, month_start: `${y}-${pad(m)}-01` };
};

module.exports = { runCalculation, runManagedScheme, finalizePeriod, evaluate };

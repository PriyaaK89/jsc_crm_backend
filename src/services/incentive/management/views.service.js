// services/incentive/management/views.service.js — NEW (Incentive Management, Dec 2026)
// Read-only data for the screens: form lists (meta / masters), Dashboard, Target-Based, My
// Incentives (CRM tab and APK sub-tabs), Team, Settings and Audit History. Lists respect the
// caller's scope (Admin / SEE_ALL: everyone; others: their reporting line); "my" data always
// comes from the login token.
const db = require("../../../config/db");
const M = require("../../../models/incentive/management/scheme.model");
const F = require("../../../models/incentive/management/finance.model");
const A = require("../../../models/incentive/incentiveApproval.model");
const C = require("../incentiveConstants");
const V = require("./constants");
const P = require("../periodService");
const R = require("./targetResolver");
const engine = require("./engine");
const calcs = require("./calculation.service");
const schemes = require("./scheme.service");
const settingsService = require("../settingsService");
const { r2, withTx, money, monthKey, monthPeriod, currentMonth, periodForScheme, fyLabel, fyOf, date, posInt } = require("./common");
const { slabFor } = require("./methods");
const { bad, forbidden } = require("../incentiveError");
const { context, requireAny, reportsOf, canSeeEmployee, INC } = require("./access");

// ====================================================================== meta / masters
const meta = async (req) => {
  const ctx = await context(req);
  const has = (code) => ctx.has(code);
  return {
    categories: V.CATEGORIES, scheme_types: V.SCHEME_TYPES, reward_types: V.REWARD_TYPES, currencies: ["INR"],
    frequencies: V.FREQUENCIES, combination_rules: V.COMBINATION_RULES.map((c) => c.label), methods: V.METHODS,
    per_unit_units: V.PER_UNIT_UNITS, distributor_stages: V.DISTRIBUTOR_STAGES.map((s) => ({ label: s.label, supported: s.supported, reason: s.supported ? null : V.NO_SOURCE })),
    exclusions: V.EXCLUSIONS, visit_purposes: C.VISIT_PURPOSES, abs_statuses: schemes.ABS_ALLOWED, abs_default_statuses: C.ABS_DEFAULT_STATUSES,
    target_types: V.TARGET_TYPES.map((t) => ({ label: t.label, code: t.code, unit: t.unit, unit_label: V.UNIT_LABELS[t.unit] || "", selectable: V.ttSelectable(t), source: t.source, reason: V.ttSelectable(t) ? null : t.reason || V.NO_SOURCE, needs: t.needs || null, value_based: !!t.valueBased })),
    calc_statuses: V.CALC_STATUS_LABELS, payment_modes: V.PAYMENT_MODES, dispute_reasons: V.DISPUTE_REASONS,
    dashboard_filters: { company: { enabled: false, reason: V.NO_SOURCE }, branch: { enabled: false, reason: V.NO_SOURCE } },
    performance_rewards: { available: false, reason: V.NO_SOURCE }, // decision 34
    me: {
      id: ctx.userId, is_admin: ctx.isAdmin, management: ctx.management, see_all: !!ctx.scope.all,
      can: {
        view: ctx.management, create: has(INC.CREATE), edit: has(INC.EDIT), delete: has(INC.DELETE), run: has(INC.RUN),
        verify_accounts: has(INC.VERIFY_ACCOUNTS), verify_hr: has(INC.VERIFY_HR), approve_management: has(INC.APPROVE_MANAGEMENT),
        approve_final: has(INC.APPROVE_FINAL), settings: has(INC.SETTINGS), payouts: has(INC.PAYOUTS), budget: has(INC.BUDGET),
        adjustments: has(INC.ADJUSTMENTS), resolve_disputes: has(INC.RESOLVE_DISPUTES), rewards: has(INC.REWARDS),
      },
      has_team: (await reportsOf(ctx.userId)).length > 0,
    },
    today: P.todayIst(), current_month: currentMonth(),
  };
};

const employees = async (req, q = {}) => {
  const ctx = await context(req);
  if (!ctx.management) throw forbidden("You do not have permission to list employees.");
  const where = ["1 = 1"];
  const params = [];
  if (q.activeOnly === "1" || q.active_only === "1") where.push("u.is_active = 1");
  if (q.q) { where.push("(u.name LIKE ? OR jr.name LIKE ? OR u.headquarter LIKE ? OR CAST(u.id AS CHAR) = ?)"); const s = `%${String(q.q).slice(0, 60)}%`; params.push(s, s, s, String(q.q)); }
  if (q.department_id) { where.push("u.department_id = ?"); params.push(posInt(q.department_id, "Department")); }
  if (q.job_role_id) { where.push("u.job_role_id = ?"); params.push(posInt(q.job_role_id, "Job role")); }
  if (q.desig) { where.push("jr.name = ?"); params.push(String(q.desig)); }
  if (q.hq) { where.push("u.headquarter = ?"); params.push(String(q.hq)); }
  if (!ctx.scope.all) { where.push("u.id IN (?)"); params.push(ctx.scope.employeeIds.length ? ctx.scope.employeeIds : [0]); }
  const [rows] = await db.query(
    `SELECT u.id, u.name, jr.name AS desig, u.job_role_id, u.department_id, d.name AS department, u.headquarter AS hq, u.state, u.area,
            m.name AS manager, u.is_active
       FROM users u
       LEFT JOIN job_roles jr ON jr.id = u.job_role_id
       LEFT JOIN department d ON d.id = u.department_id
       LEFT JOIN users m ON m.id = u.reporting_under
      WHERE ${where.join(" AND ")} ORDER BY u.name LIMIT 2000`,
    params
  );
  return rows.map((e) => ({ id: Number(e.id), name: e.name, desig: e.desig || "", job_role_id: e.job_role_id, department_id: e.department_id, department: e.department || "", hq: e.hq || "", state: e.state || "", area: e.area || "", manager: e.manager || "", active: Number(e.is_active) === 1 }));
};

const filters = async (req) => {
  const ctx = await context(req);
  if (!ctx.management) throw forbidden("You do not have permission for these lists.");
  const [[deps], [roles], [states], [hqs]] = await Promise.all([
    db.query("SELECT id, name FROM department ORDER BY name"),
    db.query("SELECT id, name, department_id FROM job_roles ORDER BY name"),
    db.query("SELECT DISTINCT state FROM users WHERE is_active = 1 AND state IS NOT NULL AND state <> '' ORDER BY state"),
    db.query("SELECT DISTINCT headquarter FROM users WHERE is_active = 1 AND headquarter IS NOT NULL AND headquarter <> '' ORDER BY headquarter"),
  ]);
  return { departments: deps, job_roles: roles, states: states.map((s) => s.state), hqs: hqs.map((h) => h.headquarter) };
};

const crops = async (req) => {
  await context(req);
  const [rows] = await db.query("SELECT c.id, c.crop_name, c.is_active FROM crops c ORDER BY c.crop_name");
  const [maps] = await db.query("SELECT crop_id, season FROM crop_season_map ORDER BY season");
  return rows.map((c) => ({ id: Number(c.id), name: c.crop_name, active: Number(c.is_active) === 1, seasons: maps.filter((m) => Number(m.crop_id) === Number(c.id)).map((m) => m.season) }));
};

const products = async (req, q = {}) => {
  await context(req);
  const params = [];
  let w = "WHERE 1 = 1";
  if (q.q) { const s = `%${String(q.q).slice(0, 60)}%`; w += " AND (st.item_name LIKE ? OR sg.name LIKE ?)"; params.push(s, s); }
  const [rows] = await db.query(
    `SELECT st.id, st.item_name, sg.name AS group_name, st.crop_id, c.crop_name
       FROM stock_items st LEFT JOIN stock_groups sg ON sg.id = st.stock_group_id LEFT JOIN crops c ON c.id = st.crop_id
      ${w} ORDER BY st.item_name LIMIT 100`, params);
  return rows.map((p) => ({ id: Number(p.id), productId: Number(p.id), name: p.item_name, group: p.group_name || "", crop_id: p.crop_id === null ? null : Number(p.crop_id), crop: p.crop_name || "" }));
};

const targetTypes = async (req) => (await meta(req)).target_types;

// ====================================================================== targets (Target-Based tab, Dashboard, Reports)
// Every target overlapping the month, with its achievement over the target's own period
// (the same sources as Batch 1 / My Targets), for the employees in the caller's scope.
const targetRows = async (conn, ctx, q = {}) => {
  const month = monthKey(q.month || currentMonth());
  const mp = monthPeriod(month);
  const scopeIds = ctx.scope.all ? null : (ctx.scope.employeeIds.length ? ctx.scope.employeeIds : [0]);
  const empFilter = q.employee_id ? posInt(q.employee_id, "Employee") : null;
  if (empFilter && !canSeeEmployee(ctx, empFilter)) throw forbidden("This employee is outside your scope.");
  const sessionOffset = await P.sessionOffsetMinutes(conn);
  const out = [];
  const typeFilter = q.target_type ? V.ttResolve(q.target_type) : null;
  const want = (code) => !typeFilter || typeFilter.code === code;
  const today = P.todayIst();
  const empSql = (col) => {
    const parts = [];
    const params = [];
    if (empFilter) { parts.push(`${col} = ?`); params.push(empFilter); } else if (scopeIds) { parts.push(`${col} IN (?)`); params.push(scopeIds); }
    return { sql: parts.length ? ` AND ${parts.join(" AND ")}` : "", params };
  };
  // employee_targets
  const typeMap = { SALE: "SALES", COLLECTION: "COLLECTION", NEW_DISTRIBUTOR: "NEW_DISTRIBUTOR" };
  const e1 = empSql("et.user_id");
  const [ets] = await conn.query(
    `SELECT et.id, et.user_id, u.name, et.target_type, et.target_amount, DATE_FORMAT(et.start_date, '%Y-%m-%d') AS start_date, DATE_FORMAT(et.end_date, '%Y-%m-%d') AS end_date, et.duration_type
       FROM employee_targets et INNER JOIN users u ON u.id = et.user_id
      WHERE et.start_date <= ? AND et.end_date >= ? ${e1.sql} ORDER BY u.name, et.start_date LIMIT 400`,
    [mp.end, mp.start, ...e1.params]
  );
  for (const t of ets) {
    const code = typeMap[t.target_type];
    if (!code || !want(code)) continue;
    const r = await R.resolve(conn, code, t.user_id, { period: { start: t.start_date, end: t.end_date }, sessionOffset, cfg: {}, scheme: null }, { withTarget: false });
    const assigned = Number(t.target_amount) || 0;
    out.push({ key: `ET${t.id}`, employee_id: Number(t.user_id), employee_name: t.name, target_type: V.ttByCode(code).label, target_name: `${t.duration_type || ""} ${t.start_date} → ${t.end_date}`.trim(), assigned, actual: r.actual.value, achievement_pct: assigned > 0 ? r2((r.actual.value / assigned) * 100) : null, unit: V.ttByCode(code).unit, status: t.end_date < today ? "Ended" : "Running", period_start: t.start_date, period_end: t.end_date, source: "employee_targets" });
  }
  // visit target templates (decision 23)
  const e2 = empSql("a.employee_id");
  const [vts] = await conn.query(
    `SELECT a.id, a.employee_id, u.name, a.status, DATE_FORMAT(a.period_start, '%Y-%m-%d') AS period_start, DATE_FORMAT(a.period_end, '%Y-%m-%d') AS period_end, d.visit_type, SUM(d.target_value) AS target_value
       FROM visit_target_assignments a INNER JOIN visit_target_assignment_details d ON d.assignment_id = a.id INNER JOIN users u ON u.id = a.employee_id
      WHERE a.period_start <= ? AND a.period_end >= ? ${e2.sql}
      GROUP BY a.id, a.employee_id, u.name, a.status, a.period_start, a.period_end, d.visit_type ORDER BY u.name LIMIT 400`,
    [mp.end, mp.start, ...e2.params]
  );
  const vtCode = { distributor: "DISTRIBUTOR_VISIT", retailer: "RETAILER_VISIT", farmer: "FARMER_VISIT" };
  for (const t of vts) {
    const code = vtCode[t.visit_type];
    if (!code || !want(code)) continue;
    const r = await R.resolve(conn, code, t.employee_id, { period: { start: t.period_start, end: t.period_end }, sessionOffset, cfg: {}, scheme: null }, { withTarget: false });
    const assigned = Number(t.target_value) || 0;
    out.push({ key: `VT${t.id}-${t.visit_type}`, employee_id: Number(t.employee_id), employee_name: t.name, target_type: V.ttByCode(code).label, target_name: `${t.period_start} → ${t.period_end}`, assigned, actual: r.actual.value, achievement_pct: assigned > 0 ? r2((r.actual.value / assigned) * 100) : null, unit: "VISITS", status: t.status || (t.period_end < today ? "Ended" : "Running"), period_start: t.period_start, period_end: t.period_end, source: "visit_target_assignments" });
  }
  // typed scheme targets (decision 31)
  const st = await M.listTargets(conn, { start: mp.start, end: mp.end });
  for (const t of st) {
    if (empFilter && t.employee_id !== empFilter) continue;
    if (scopeIds && !scopeIds.includes(t.employee_id)) continue;
    if (!want(t.target_type)) continue;
    const scheme = await M.getScheme(conn, t.scheme_id);
    const version = await M.getVersion(conn, scheme.id, scheme.current_version);
    const conf = (version && version.config) || {};
    const r = await R.resolve(conn, t.target_type, t.employee_id, { period: { start: t.period_start, end: t.period_end }, sessionOffset, cfg: conf.cfg || {}, mapping: { cropIds: conf.crop_ids || [], itemIds: conf.item_ids || [] }, scheme }, { withTarget: false });
    out.push({ key: `ST${t.id}`, employee_id: t.employee_id, employee_name: t.employee_name, target_type: V.ttByCode(t.target_type).label, target_name: `${t.scheme_code} · ${t.period_start} → ${t.period_end}`, assigned: t.target_value, actual: r.actual.value, achievement_pct: t.target_value > 0 ? r2((r.actual.value / t.target_value) * 100) : null, unit: t.unit, status: t.period_end < today ? "Ended" : "Running", period_start: t.period_start, period_end: t.period_end, source: "incentive_scheme_targets", scheme_id: t.scheme_id });
  }
  return out;
};
const targets = async (req, q) => {
  const ctx = await context(req);
  if (!ctx.management) throw forbidden("You do not have permission to view targets.");
  return targetRows(db, ctx, q);
};

// ====================================================================== dashboard (prototype GET /dashboard)
const dashboard = async (req, q = {}) => {
  const ctx = await context(req);
  if (!ctx.management) throw forbidden("You do not have permission to view the incentive dashboard.");
  let range = null;
  if (q.from && q.to) range = { from: date(q.from, "From", { allowNull: false }), to: date(q.to, "To", { allowNull: false }) };
  else if (q.fy && !q.month) { const m = /^(\d{4})-\d{2}$/.exec(String(q.fy).replace(/^FY\s*/, "")); if (!m) throw bad("FY must look like 2026-27."); range = { from: `${m[1]}-04-01`, to: `${Number(m[1]) + 1}-03-31` }; }
  const month = q.month ? monthKey(q.month) : currentMonth();
  const p = range ? { key: `${range.from}_${range.to}`, label: `${range.from} → ${range.to}`, start: range.from, end: range.to } : monthPeriod(month);
  const rows = await calcs.listRows(db, ctx, { ...(range ? { from: range.from, to: range.to } : { month }), scheme_id: q.scheme_id || null, employee_id: q.employee_id || null, desig: q.desig || null, state: q.state || null });
  const sum = (list, key) => r2(list.reduce((a, r) => a + Number(r[key] || 0), 0));
  const schemeRows = await M.listSchemes(db, {});
  const live = schemeRows.filter((s) => s.status !== "ARCHIVED");
  const active = live.filter((s) => s.status === "ACTIVE");
  const upcoming = live.filter((s) => s.status === "PUBLISHED" || s.status === "DRAFT" || (s.valid_from > P.todayIst() && s.status !== "CLOSED"));
  const asg = await M.listAssignments(db, { status: "ACTIVE", employeeIds: ctx.scope.all ? null : ctx.scope.employeeIds });
  let participants = new Set(asg.map((a) => Number(a.employee_id)));
  rows.forEach((r) => participants.add(r.employee_id));
  if (q.employee_id) participants = new Set([...participants].filter((x) => x === Number(q.employee_id)));
  const provisional = rows.filter((c) => ["Provisional", "Pending Verification", "Verified", "Pending Approval"].includes(c.status));
  const approved = rows.filter((c) => ["Approved", "PayoutScheduled"].includes(c.status));
  const paid = rows.filter((c) => c.status === "Paid");
  const onHold = rows.filter((c) => c.status === "On Hold");
  const mBudget = await F.getBudget(db, "MONTHLY", month);
  const seasonLabels = [...new Set(active.filter((s) => s.is_seasonal && s.season_label).map((s) => s.season_label))];
  let seasonalBudget = null;
  for (const l of seasonLabels) { const b = await F.getBudget(db, "SEASONAL", l); if (b) seasonalBudget = r2((seasonalBudget || 0) + b.amount); }
  const mp = monthPeriod(month);
  const [[mUsage]] = await db.query("SELECT COALESCE(SUM(final_amount), 0) AS t FROM incentive_calculations WHERE period_start = ? AND period_end = ? AND status <> 'VOID'", [mp.start, mp.end]);
  const schemeTotals = {};
  rows.forEach((c) => { schemeTotals[c.scheme_name] = (schemeTotals[c.scheme_name] || 0) + Number(c.final_amount || 0); });
  const empTotals = {};
  rows.forEach((c) => { empTotals[c.employee_name] = (empTotals[c.employee_name] || 0) + Number(c.final_amount || 0); });
  // FY options from the data (schemes and calculations), never a fixed list
  const [[span]] = await db.query("SELECT MIN(valid_from) AS a, MAX(COALESCE(valid_to, valid_from)) AS b FROM incentive_schemes");
  const today = P.todayIst();
  const firstY = span && span.a ? fyOf(Number(String(span.a).slice(0, 4)), Number(String(span.a).slice(5, 7))) : fyOf(Number(today.slice(0, 4)), Number(today.slice(5, 7)));
  const lastY = fyOf(Number(today.slice(0, 4)), Number(today.slice(5, 7)));
  const fyOptions = [];
  for (let y = Math.max(firstY, lastY - 9); y <= lastY; y += 1) fyOptions.push(`FY ${fyLabel(y)}`);
  return {
    period: { key: p.key, label: p.label, start: p.start, end: p.end },
    filters: { company: "", branch: "", state: q.state || "", employee_id: q.employee_id || "", scheme_id: q.scheme_id || "", desig: q.desig || "", fy: q.fy || "" },
    disabled_filters: { company: V.NO_SOURCE, branch: V.NO_SOURCE },
    fy_options: fyOptions.reverse(),
    kpis: {
      totalSchemes: live.length, activeSchemes: active.length, upcomingSchemes: upcoming.length, participatingEmployees: participants.size,
      totalCalculated: sum(rows, "gross_amount"), provisional: sum(provisional, "final_amount"), approved: sum(approved, "final_amount"),
      paid: sum(paid, "final_amount"), pending: r2(sum(provisional, "final_amount") + sum(onHold, "final_amount")),
      rejected: rows.filter((c) => c.status === "Rejected").length,
      monthlyBudget: mBudget ? mBudget.amount : null, seasonalBudget,
      remainingMonthlyBudget: mBudget ? r2(mBudget.amount - Number(mUsage.t || 0)) : null,
    },
    schemeTotals: Object.entries(schemeTotals).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => [k, r2(v)]),
    topEmployees: Object.entries(empTotals).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, v]) => [k, r2(v)]),
    byStatus: ["Provisional", "Pending Verification", "Verified", "Pending Approval", "Approved", "PayoutScheduled", "Paid", "On Hold", "Rejected", "Disputed"]
      .map((st) => ({ status: st, count: rows.filter((c) => c.status === st).length, amount: sum(rows.filter((c) => c.status === st), "final_amount") })),
  };
};

// ====================================================================== My Incentives (token employee only)
const nextSlabOf = (slabs, pct, target, actual) => {
  const sorted = (slabs || []).slice().sort((a, b) => Number(a.min_pct) - Number(b.min_pct));
  const next = sorted.find((s) => Number(s.min_pct) > (pct || 0));
  if (!next) return { next_slab: null, remaining_for_next: null };
  const need = target ? r2((Number(next.min_pct) / 100) * target - (actual || 0)) : null;
  return { next_slab: next.label || `${next.min_pct}%+`, next_slab_min_pct: Number(next.min_pct), remaining_for_next: need !== null && need > 0 ? need : 0 };
};

const myIncentives = async (req) => {
  const ctx = await context(req);
  const me = ctx.userId;
  const own = { ...ctx, scope: { employeeIds: [me] } };
  const all = await calcs.listRows(db, own, {});
  const sum = (list, key = "final_amount") => r2(list.reduce((a, c) => a + Number(c[key] || 0), 0));
  const byPeriod = {};
  all.forEach((c) => {
    const k = c.period;
    if (!byPeriod[k]) byPeriod[k] = { period: k, label: c.period_label, total: 0, count: 0, paid: 0, pending: 0 };
    byPeriod[k].total = r2(byPeriod[k].total + c.final_amount); byPeriod[k].count += 1;
    if (c.status === "Paid") byPeriod[k].paid = r2(byPeriod[k].paid + c.final_amount); else byPeriod[k].pending = r2(byPeriod[k].pending + c.final_amount);
  });
  const cur = currentMonth();
  const [cy, cm] = cur.split("-").map(Number);
  const prevD = new Date(Date.UTC(cy, cm - 2, 1));
  const prev = `${prevD.getUTCFullYear()}-${String(prevD.getUTCMonth() + 1).padStart(2, "0")}`;
  const inMonth = (c, key) => { const mp = monthPeriod(key); return c.period_start <= mp.end && c.period_end >= mp.start; };
  // assigned schemes: active (running now) and upcoming (not started yet)
  const asg = await M.listAssignments(db, { employeeId: me, status: "ACTIVE" });
  const today = P.todayIst();
  const sessionOffset = await P.sessionOffsetMinutes(db);
  const active = [];
  const upcoming = [];
  const yourTargets = [];
  let todaysEstimate = 0;
  for (const a of asg) {
    const s = await M.getScheme(db, a.scheme_id);
    if (!s || s.scheme_kind !== "V2") continue;
    const card = { scheme_id: s.id, code: s.scheme_code, name: s.name, category: s.category, frequency: schemes.FREQ_LABEL[s.frequency], status: V.SCHEME_STATUS_LABEL[s.status], start_date: s.valid_from, end_date: s.valid_to, effective_from: a.effective_from, effective_to: a.effective_to };
    // NEW (Dec 2026): the complete live scheme configuration and its readable terms (APK details)
    card.details = await schemes.employeeScheme(db, s);
    try { card.current_period = (({ key, label, start, end }) => ({ key, label, start, end }))(periodForScheme(s, cur)); } catch (_) { card.current_period = null; }
    if (["PUBLISHED", "DRAFT"].includes(s.status) || s.valid_from > today || a.effective_from > today) { upcoming.push(card); continue; }
    if (s.status !== "ACTIVE") continue;
    active.push(card);
    // Your Targets card: live estimate for the current period (reads only, nothing stored)
    try {
      const version = await M.getVersion(db, s.id, s.current_version);
      const period = periodForScheme(s, cur);
      if (period.start > today) continue;
      const ev = await engine.evaluate(db, { scheme: s, version, employee: { id: me }, period, sessionOffset });
      const conf = version.config || {};
      const target = ev.calc.target_value;
      const actual = ev.calc.achieved_value;
      const pct = ev.calc.achievement_pct;
      const slab = pct !== null ? slabFor(conf.slabs || [], pct) : null;
      todaysEstimate = r2(todaysEstimate + ev.calc.gross_amount);
      const remainingDays = Math.max(0, Math.round((Date.parse(period.end) - Date.parse(today)) / 86400000));
      yourTargets.push({
        scheme_id: s.id, scheme: `${s.scheme_code} · ${s.name}`, target_type: ev.calc.target_type ? (V.ttByCode(ev.calc.target_type) || {}).label || ev.calc.target_type : null,
        assigned_target: target, actual_achievement: actual, achievement_pct: pct, over_achievement: pct !== null && pct > 100 ? r2(pct - 100) : 0,
        pending_achievement: target !== null ? r2(Math.max(0, target - actual)) : null, current_slab: slab ? slab.label || `${slab.min_pct}%+` : null,
        estimated_incentive: ev.calc.gross_amount, ...nextSlabOf(conf.slabs, pct, target, actual),
        scheme_dates: `${s.valid_from} → ${s.valid_to || "open"}`, period: period.label, remaining_days: remainingDays,
        no_target: !!ev.calc.formula.result.no_target, detail: ev.calc.detail, method: version.method_v2,
      });
    } catch (err) {
      if (!err || !err.isIncentiveError) throw err;
      yourTargets.push({ scheme_id: s.id, scheme: `${s.scheme_code} · ${s.name}`, error: err.message });
    }
  }
  const [rewards, payments, disputes, [notes]] = await Promise.all([
    F.listRewards(db, { employeeId: me }), F.listPayouts(db, { employeeId: me }), F.listDisputes(db, { employeeId: me }),
    db.query("SELECT id, type, title, message, ref_id, is_read, created_at FROM beat_notifications WHERE user_id = ? AND SUBSTR(type, 1, 4) = 'INC_' ORDER BY id DESC LIMIT 20", [me]),
  ]);
  const seasonal = all.filter((c) => /Seasonal|Crop Season/.test(c.category) || false);
  return {
    totals: { calculated: sum(all), paid: sum(all.filter((c) => c.status === "Paid")), pending: sum(all.filter((c) => !["Paid", "Rejected", "Void"].includes(c.status))), schemes: new Set(all.map((c) => c.scheme_id)).size },
    kpis: {
      todays_estimated_incentive: todaysEstimate,
      current_month: sum(all.filter((c) => inMonth(c, cur))), previous_month: sum(all.filter((c) => inMonth(c, prev))),
      current_season: sum(seasonal.filter((c) => c.period_end >= today)),
      approved: sum(all.filter((c) => ["Approved", "PayoutScheduled"].includes(c.status))), paid: sum(all.filter((c) => c.status === "Paid")),
      pending: sum(all.filter((c) => ["Provisional", "Pending Verification", "Verified", "Pending Approval", "On Hold", "Disputed"].includes(c.status))),
      rejected: sum(all.filter((c) => c.status === "Rejected")), total_earned: sum(all.filter((c) => c.status === "Paid")), upcoming_schemes: upcoming.length,
    },
    byPeriod: Object.values(byPeriod).sort((a, b) => String(b.period).localeCompare(String(a.period))),
    calculations: all, targets: yourTargets, active_schemes: active, upcoming_schemes: upcoming,
    rewards: rewards.map((r) => ({ ...r, status: V.REWARD_STATUS_LABEL[r.status] })),
    payments: payments.map((p) => ({ ...p, status: V.PAYOUT_STATUS_LABEL[p.status] })),
    disputes: disputes.map((d) => ({ ...d, status: V.DISPUTE_STATUS_LABEL[d.status] })),
    notifications: notes.map((n) => ({ ...n, is_read: Number(n.is_read) === 1 })),
    performance_rewards: { available: false, reason: V.NO_SOURCE },
  };
};

// ====================================================================== Team (prototype GET /team-incentives)
const teamIncentives = async (req, q = {}) => {
  const ctx = await context(req);
  const reports = await reportsOf(ctx.userId);
  if (!ctx.scope.all && !reports.length) throw forbidden("No team reporting hierarchy found for this user");
  const rows = await calcs.listRows(db, ctx, q.month ? { month: q.month } : {});
  const team = rows.filter((c) => c.employee_id !== ctx.userId || ctx.scope.all);
  const byEmp = {};
  team.forEach((c) => {
    if (!byEmp[c.employee_id]) byEmp[c.employee_id] = { employee_id: c.employee_id, employee_name: c.employee_name, desig: c.desig, total: 0, paid: 0, pending: 0, count: 0 };
    const e = byEmp[c.employee_id];
    e.total = r2(e.total + c.final_amount); e.count += 1;
    if (c.status === "Paid") e.paid = r2(e.paid + c.final_amount); else e.pending = r2(e.pending + c.final_amount);
  });
  const [members] = reports.length ? await db.query("SELECT u.id, u.name, jr.name AS desig, u.headquarter AS hq FROM users u LEFT JOIN job_roles jr ON jr.id = u.job_role_id WHERE u.id IN (?) ORDER BY u.name", [reports]) : [[]];
  return {
    scope: ctx.scope.all ? "all" : "team",
    members: members.map((m) => ({ id: Number(m.id), name: m.name, desig: m.desig || "", hq: m.hq || "" })),
    employees: Object.values(byEmp).sort((a, b) => b.total - a.total),
    totals: { amount: r2(team.reduce((a, c) => a + c.final_amount, 0)), records: team.length },
  };
};

// ====================================================================== Settings (prototype shape + Batch 1 levels)
const getSettings = async (req) => {
  const ctx = await context(req);
  if (!ctx.management) throw forbidden("You do not have permission to view incentive settings.");
  const s = await A.getSettings(db);
  const all = await settingsService.getAll();
  return {
    key: "module", enabled: s.module_enabled !== false,
    defaults: {
      combination_rule: (V.COMBINATION_RULES.find((c) => c.code === s.default_combination_rule) || V.COMBINATION_RULES[0]).label,
      max_monthly: s.max_combined_month === null || s.max_combined_month === undefined ? null : Number(s.max_combined_month),
      max_per_employee: s.max_per_employee_month === null || s.max_per_employee_month === undefined ? null : Number(s.max_per_employee_month),
      max_pending_days: s.max_pending_days === null || s.max_pending_days === undefined ? null : Number(s.max_pending_days),
    },
    final_admin_threshold: all.settings.final_admin_threshold, approval_levels: all.approval_levels,
  };
};
const updateSettings = async (req) => {
  const ctx = await context(req);
  requireAny(ctx, [INC.SETTINGS], "Only users with Manage Incentive Settings can change module settings.");
  const b = req.body || {};
  const out = {};
  if (b.enabled !== undefined) out.module_enabled = b.enabled === true || b.enabled === 1 || b.enabled === "true";
  // moved from the old Settings page: amounts above this need an Admin at the final level
  // (same rule and message as settingsService.updateSettings)
  if (b.final_admin_threshold !== undefined) {
    if (b.final_admin_threshold === null || b.final_admin_threshold === "") out.final_admin_threshold = null;
    else {
      const t = Number(b.final_admin_threshold);
      if (!Number.isFinite(t) || t < 0) throw bad("Admin approval threshold must be 0 or more, or empty.");
      out.final_admin_threshold = t;
    }
  }
  const d = b.defaults || {};
  if (d.combination_rule !== undefined) {
    const c = V.COMBINATION_RULES.find((x) => x.label === d.combination_rule || x.code === d.combination_rule);
    if (!c) throw bad("Default combination rule is not valid.");
    out.default_combination_rule = c.code;
  }
  const capOf = (v, name) => { const x = money(v, name); return x ? x : null; };
  if (d.max_monthly !== undefined) out.max_combined_month = capOf(d.max_monthly, "Max combined ₹ / month");
  if (d.max_per_employee !== undefined) out.max_per_employee_month = capOf(d.max_per_employee, "Max ₹ per employee / month");
  if (d.max_pending_days !== undefined) {
    if (d.max_pending_days === null || d.max_pending_days === "" || Number(d.max_pending_days) === 0) out.max_pending_days = null;
    else { const x = Number(d.max_pending_days); if (!Number.isInteger(x) || x < 1) throw bad("Max pending-days must be a whole number of at least 1, or empty."); out.max_pending_days = x; }
  }
  if (!Object.keys(out).length) throw bad("Nothing to change.");
  await withTx(async (conn) => {
    const before = await A.getSettings(conn);
    for (const [k, v] of Object.entries(out)) await A.setSetting(conn, k, v, ctx.userId);
    await A.audit(conn, { entityType: "SETTINGS", action: "MGMT_UPDATE", actorId: ctx.userId, detail: { before, after: out } });
  }, { checkEnabled: false }); // the switch itself can always be changed
  return getSettings(req);
};

// ====================================================================== Audit History (prototype shape)
const audit = async (req, q = {}) => {
  const ctx = await context(req);
  if (!ctx.management) throw forbidden("You do not have permission to view the audit history.");
  const where = [];
  const params = [];
  if (q.entity) { where.push("a.entity_type = ?"); params.push(String(q.entity).toUpperCase()); }
  if (q.action) { where.push("a.action LIKE ?"); params.push(`%${String(q.action).slice(0, 60)}%`); }
  if (q.user_id) { where.push("a.actor_id = ?"); params.push(posInt(q.user_id, "User")); }
  if (q.q) { const s = `%${String(q.q).slice(0, 60)}%`; where.push("(a.action LIKE ? OR a.entity_type LIKE ? OR u.name LIKE ? OR a.detail_json LIKE ?)"); params.push(s, s, s, s); }
  const limit = Math.min(Math.max(Number(q.limit) || 200, 1), 1000);
  const [rows] = await db.query(
    `SELECT a.id, a.entity_type, a.entity_id, a.action, a.actor_id, u.name AS actor_name, a.detail_json, a.created_at
       FROM incentive_audit_logs a LEFT JOIN users u ON u.id = a.actor_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY a.id DESC LIMIT ?`,
    [...params, limit]
  );
  return rows.map((a) => ({ id: Number(a.id), at: a.created_at, user_id: a.actor_id, user_name: a.actor_name, action: a.action, entity: a.entity_type, entity_id: a.entity_id, detail: a.detail_json ? String(a.detail_json).slice(0, 400) : "" }));
};

module.exports = { meta, employees, filters, crops, products, targetTypes, targets, targetRows, dashboard, myIncentives, teamIncentives, getSettings, updateSettings, audit };
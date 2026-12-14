// services/incentive/calculationEngine.js — NEW (Incentive Management, Release 1, Dec 2026)
// Calculates one scheme for one period:
//   eligible employees -> achievement from the real source tables -> target -> method -> amount
// and stores one row per employee in incentive_calculations, with every source row
// (incentive_calc_sources) and a snapshot of each calculation (incentive_calc_snapshots).
//
// Safety:
//   * The scheme row is locked (SELECT ... FOR UPDATE) for the whole run: two runs of the same
//     scheme never interleave; UNIQUE(scheme, employee, period) stops duplicate rows.
//   * Rows already in approval, approved or paid are never touched (counted as skipped_locked).
//   * One database transaction per run: all rows of a run are written, or none.
//   * Nothing is written to any existing table.
const db = require("../../config/db");
const S = require("../../models/incentive/incentiveScheme.model");
const CM = require("../../models/incentive/incentiveCalculation.model");
const SRC = require("../../models/incentive/incentiveSource.model");
const T = require("../../models/incentive/incentiveTarget.model");
const A = require("../../models/incentive/incentiveApproval.model");
const C = require("./incentiveConstants");
const P = require("./periodService");
const { compute, r2, r3 } = require("./calculationMethods");
const { unitOf } = require("./schemeConfig");
const { teamIds, directReportIds } = require("./incentivePermissions");
const { bad, conflict } = require("./incentiveError");
const settingsService = require("./settingsService");

// employees whose achievement counts for `employeeId` under the scheme's scope (decision B6)
const achievementEmployees = async (scope, employeeId) => {
  if (scope === "TEAM_ALL") return teamIds(employeeId);
  if (scope === "TEAM_DIRECT") return directReportIds(employeeId);
  return [Number(employeeId)];
};

// ------------------------------------------------------------------ target (decision B5)
const resolveTarget = async (conn, { scheme, version, employeeId, period }) => {
  const notes = [];
  const src = version.target_source;
  if (src === "NONE") return { value: null, source: src, refs: [], notes, applyCategories: [], areaTargetId: null };

  if (src === "EMPLOYEE_TARGET") {
    const rows = await T.employeeTargets(conn, { employeeId, targetType: C.EMPLOYEE_TARGET_TYPE[scheme.measure], start: period.start, end: period.end });
    if (!rows.length) {
      notes.push("NO_TARGET: no employee target of this type lies inside the period.");
      return { value: null, source: src, refs: [], notes, applyCategories: [], areaTargetId: null };
    }
    const value = rows.reduce((a, r) => a + r.target_amount, 0);
    const refs = rows.map((r) => ({ employee_target_id: r.id, start: r.start_date, end: r.end_date, amount: r.target_amount }));
    let applyCategories = [];
    let areaTargetId = null;
    if (rows.length === 1 && scheme.achievement_scope === "SELF") {
      // same scope as My Targets for this target: its categories (sales) / its areas (collection)
      if (scheme.measure === "SALES" && rows[0].category_ids.length) {
        if (version.config.stock_category_ids.length || version.config.stock_item_ids.length) {
          notes.push("TARGET_SCOPE_DIFFERS: the scheme's own category / item filter is used, not the target's categories.");
        } else {
          applyCategories = rows[0].category_ids;
          notes.push(`Target categories applied (as in My Targets): ${applyCategories.join(", ")}.`);
        }
      }
      if (scheme.measure === "COLLECTION" && rows[0].area_count > 0) {
        areaTargetId = rows[0].id;
        notes.push("Target areas applied (as in My Targets).");
      }
    } else if (rows.length > 1) {
      notes.push(`MULTIPLE_TARGETS: ${rows.length} targets inside the period were added together; their categories / areas are not applied.`);
    } else if (scheme.achievement_scope !== "SELF") {
      notes.push("Team scope: the manager's own target is used; its categories / areas are not applied to the team.");
    }
    return { value, source: src, refs, notes, applyCategories, areaTargetId };
  }

  if (src === "VISIT_TARGET") {
    const rows = await T.visitTargets(conn, { employeeId, start: period.start, end: period.end, visitTypes: version.config.visit_types || [] });
    if (!rows.length) {
      notes.push("NO_TARGET: no visit target assignment lies inside the period.");
      return { value: null, source: src, refs: [], notes, applyCategories: [], areaTargetId: null };
    }
    return { value: rows.reduce((a, r) => a + r.target_value, 0), source: src, refs: rows.map((r) => ({ visit_target_assignment_id: r.id, start: r.period_start, end: r.period_end, value: r.target_value })), notes, applyCategories: [], areaTargetId: null };
  }

  // SCHEME_TARGET
  const t = await T.schemeTarget(conn, { schemeId: scheme.id, employeeId, start: period.start, end: period.end });
  if (!t) {
    notes.push("NO_TARGET: no scheme target entered for this employee and period.");
    return { value: null, source: src, refs: [], notes, applyCategories: [], areaTargetId: null };
  }
  return { value: t.target_value, source: src, refs: [{ incentive_scheme_target_id: t.id }], notes, applyCategories: [], areaTargetId: null };
};

// ------------------------------------------------------------------ achievement
const achievement = async (conn, { scheme, config, employeeIds, period, target, sessionOffset }) => {
  const warnings = [];
  let rows = [];
  const detail = {};
  if (scheme.measure === "SALES") {
    const categoryIds = config.stock_category_ids.length ? config.stock_category_ids : target.applyCategories;
    const args = { employeeIds, start: period.start, end: period.end, basis: config.basis, categoryIds, itemIds: config.stock_item_ids };
    const sales = await SRC.salesRows(conn, args);
    rows = rows.concat(sales);
    detail.sales = r3(sales.reduce((a, r) => a + r.value, 0));
    if (config.net_of_credit_notes) {
      const cns = await SRC.creditNoteRows(conn, args);
      rows = rows.concat(cns);
      detail.credit_notes = r3(cns.reduce((a, r) => a + r.value, 0));
    }
  } else if (scheme.measure === "COLLECTION") {
    rows = target.areaTargetId
      ? await SRC.collectionRowsInAreas(conn, { employeeIds, start: period.start, end: period.end, targetId: target.areaTargetId })
      : await SRC.collectionRows(conn, { employeeIds, start: period.start, end: period.end });
    const bounced = await SRC.bouncedAbsReceipts(conn, { employeeIds, start: period.start, end: period.end });
    if (bounced.length) {
      warnings.push(`Excluded ${bounced.length} receipt(s) whose ABS advance payment BOUNCED: ${bounced.map((b) => b.voucher_no).join(", ")}.`);
      detail.bounced_abs_receipts = bounced.map((b) => ({ id: Number(b.id), voucher_no: b.voucher_no, amount: Number(b.total_amount) }));
    }
    detail.bounce_rule = "Only ABS advance receipts with a BOUNCED ABS payment are excluded; no bounce rule exists for ordinary receipts (pending Accounts decision).";
  } else if (scheme.measure === "VISITS") {
    const v = await SRC.visitRows(conn, { employeeIds, start: period.start, end: period.end, config, sessionOffset });
    rows = v.rows;
    detail.visits_found = v.total_found;
    detail.visits_excluded = v.excluded;
    if (v.total_found && !v.rows.length) warnings.push(`${v.total_found} visit(s) found, none met the scheme's rules (${Object.entries(v.excluded).map(([k, n]) => `${n} ${k}`).join(", ")}).`);
  } else if (scheme.measure === "ABS") {
    rows = await SRC.absRows(conn, { employeeIds, start: period.start, end: period.end, config });
  } else if (scheme.measure === "NEW_DISTRIBUTOR") {
    rows = await SRC.newDistributorRows(conn, { employeeIds, start: period.start, end: period.end, sessionOffset });
  } else {
    throw bad("Unknown measure.");
  }
  let achieved = r3(rows.reduce((a, r) => a + r.value * r.sign, 0));
  if (achieved < 0) {
    warnings.push(`Net achievement was ${achieved} (credit notes above sales); counted as 0.`);
    achieved = 0;
  }
  return { achieved, rows, warnings, detail };
};

// one employee: everything needed for a calculation row (no writes)
const evaluate = async (conn, { scheme, version, employee, period, sessionOffset }) => {
  const employeeId = Number(employee.id);
  const employeeIds = await achievementEmployees(scheme.achievement_scope, employeeId);
  const target = await resolveTarget(conn, { scheme, version, employeeId, period });
  const ach = await achievement(conn, { scheme, config: version.config, employeeIds, period, target, sessionOffset });
  const result = compute(version.method, version.config, { target: target.value, achieved: ach.achieved });
  const formula = {
    formula_version: result.formula_version,
    scheme: { id: scheme.id, code: scheme.scheme_code, name: scheme.name, version: version.version, measure: scheme.measure, method: version.method, scope: scheme.achievement_scope },
    unit: unitOf(scheme.measure, version.config),
    period: { start: period.start, end: period.end, label: period.label, closed_when_calculated: period.closed },
    employees_counted: employeeIds,
    target: { source: target.source, value: target.value, refs: target.refs, notes: target.notes },
    achievement: { value: ach.achieved, rows: ach.rows.length, detail: ach.detail },
    config: version.config,
    result: { eligible: result.eligible, reason: result.reason, slab: result.slab, gross: result.gross, final: result.final, cap_applied: result.cap_applied },
    steps: result.steps,
    warnings: [...target.notes.filter((n) => /^[A-Z_]+:/.test(n)), ...ach.warnings],
  };
  return {
    calc: {
      scheme_id: scheme.id, scheme_version: version.version, employee_id: employeeId,
      period_start: period.start, period_end: period.end, period_label: period.label,
      measure: scheme.measure, method: version.method, target_source: version.target_source,
      target_value: target.value === null ? null : r3(target.value), achieved_value: ach.achieved,
      achievement_pct: result.achievement_pct, gross_amount: r2(result.gross), cap_applied: result.cap_applied,
      final_amount: r2(result.final), formula,
    },
    sources: ach.rows,
  };
};

// ------------------------------------------------------------------ run (writes)
const runScheme = async (req, schemeId, ref) => {
  await settingsService.assertEnabled();
  const actorId = Number(req.user.id);
  const conn = await db.getConnection();
  let runMeta = null;
  try {
    await conn.beginTransaction();
    await settingsService.assertEnabled(conn);
    const scheme = await S.getScheme(conn, schemeId, { lock: true });
    if (!scheme) throw bad("Scheme not found.");
    // NEW (Incentive Management): Incentive Management schemes are calculated by the Incentive Management engine (POST /incentives/manage/calculate)
    if (scheme.scheme_kind === "V2") throw conflict("MANAGED_SCHEME", "This scheme was created in Incentive Management; calculate it there.");
    if (!["ACTIVE", "CLOSED"].includes(scheme.status)) {
      throw conflict("SCHEME_STATUS", scheme.status === "PAUSED" ? "The scheme is paused; resume it to calculate." : "Only active (or closed, for past periods) schemes can be calculated.");
    }
    const version = await S.getVersion(conn, scheme.id, scheme.current_version);
    const defined = await S.listPeriodRows(conn, scheme.id);
    const period = P.resolvePeriod(scheme, ref || {}, defined);
    if (period.start > P.todayIst()) throw bad(`${period.label} has not started yet.`);
    const sessionOffset = await P.sessionOffsetMinutes(conn);
    runMeta = { scheme_id: scheme.id, scheme_version: version.version, period_start: period.start, period_end: period.end, period_label: period.label, run_by: actorId };
    const runId = await CM.insertRun(conn, runMeta);

    const employees = await S.eligibleEmployees(conn, scheme.id);
    const counts = { employees_total: employees.length, created_count: 0, updated_count: 0, skipped_locked: 0 };
    const skipped = [];
    for (const employee of employees) {
      const existing = await CM.findCalcForUpdate(conn, { schemeId: scheme.id, employeeId: employee.id, start: period.start, end: period.end });
      if (existing && !C.RECALCULABLE.includes(existing.status)) {
        counts.skipped_locked += 1;
        skipped.push({ employee_id: Number(employee.id), status: existing.status });
        continue;
      }
      const { calc, sources } = await evaluate(conn, { scheme, version, employee, period, sessionOffset });
      calc.last_run_id = runId;
      calc.calculated_by = actorId;
      let calcId;
      let rowVersion;
      if (existing) {
        const affected = await CM.updateCalc(conn, existing.id, calc, existing.row_version);
        if (affected !== 1) throw conflict("CALCULATION_CHANGED", "A calculation changed during the run. Run it again.");
        calcId = existing.id;
        rowVersion = Number(existing.row_version) + 1;
        counts.updated_count += 1;
      } else {
        calcId = await CM.insertCalc(conn, calc);
        rowVersion = 1;
        counts.created_count += 1;
      }
      await CM.replaceSources(conn, calcId, sources);
      await CM.insertSnapshot(conn, { calculationId: calcId, runId, rowVersion, snapshot: { ...calc, status: "CALCULATED", sources_count: sources.length }, actorId });
    }
    const message = skipped.length ? `${skipped.length} employee(s) skipped: already in approval / approved.` : null;
    await CM.finishRun(conn, runId, { status: "COMPLETED", ...counts, message });
    await A.audit(conn, { entityType: "SCHEME", entityId: scheme.id, action: "CALCULATE", actorId, detail: { run_id: runId, period, ...counts, skipped } });
    await conn.commit();
    return { run_id: runId, period, ...counts, skipped };
  } catch (err) {
    await conn.rollback();
    if (err && err.code === "ER_DUP_ENTRY") err = conflict("CALCULATION_EXISTS", "Another calculation for this scheme and period was saved at the same time. Run it again.");
    if (runMeta) {
      try { await CM.insertFailedRun(db, { ...runMeta, message: err.message }); } catch (e) { /* the run log must not hide the real error */ }
    }
    throw err;
  } finally {
    conn.release();
  }
};

// ------------------------------------------------------------------ live preview (no writes)
// used by My Incentives to show progress in the current period; never stored, never approved
const preview = async (scheme, employee, period) => {
  const version = await S.getVersion(db, scheme.id, scheme.current_version);
  const sessionOffset = await P.sessionOffsetMinutes(db);
  const { calc, sources } = await evaluate(db, { scheme, version, employee, period, sessionOffset });
  return { ...calc, sources_count: sources.length, preview: true };
};

module.exports = { runScheme, preview, evaluate, resolveTarget, achievementEmployees };

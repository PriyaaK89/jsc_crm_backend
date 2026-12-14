// services/incentive/management/targetResolver.js — NEW (Incentive Management, Dec 2026)
// For one target type, employee and period: the TARGET (from the system confirmed for that type)
// and the ACHIEVED value (from your real tables), with every source row for traceability.
// Reads only. Target systems (plan section 5): employee_targets (Sales, Collection, New
// Distributor), visit target templates (visit types, decision 23), approved beat plans
// (decision 22), typed scheme targets entered with the Targets button (decision 31).
const SRC = require("../../../models/incentive/incentiveSource.model");
const T = require("../../../models/incentive/incentiveTarget.model");
const SV = require("../../../models/incentive/management/source.model");
const M = require("../../../models/incentive/management/scheme.model");
const V = require("./constants");
const { r3 } = require("./common");
const { bad } = require("../incentiveError");

const sum = (rows) => r3(rows.reduce((a, r) => a + r.value * r.sign, 0));

/**
 * @param ctx { scheme, cfg, mapping:{cropIds,itemIds}, period, sessionOffset }
 * @returns { code, label, unit, target:{value,refs,notes}, actual:{value,rows,warnings,detail} }
 */
const resolve = async (conn, code, employeeId, ctx, { withTarget = true } = {}) => {
  const tt = V.ttByCode(code);
  if (!tt || !V.ttSelectable(tt)) throw bad(`${tt ? tt.label : code}: ${tt && tt.reason ? tt.reason : "not available"}.`);
  const { period, sessionOffset, cfg = {}, mapping = { cropIds: [], itemIds: [] }, scheme } = ctx;
  const emp = Number(employeeId);
  const ids = [emp];
  const target = { value: null, refs: [], notes: [] };
  const warnings = [];
  const detail = {};
  let rows = [];
  let applyCategories = [];
  let areaTargetId = null;

  // ---------------- target
  if (withTarget) {
    if (tt.source === "EMPLOYEE") {
      const list = await T.employeeTargets(conn, { employeeId: emp, targetType: tt.employeeType, start: period.start, end: period.end });
      if (list.length) {
        target.value = r3(list.reduce((a, r) => a + r.target_amount, 0));
        target.refs = list.map((r) => ({ employee_target_id: r.id, amount: r.target_amount }));
        if (list.length === 1 && code === "SALES" && list[0].category_ids.length) { applyCategories = list[0].category_ids; target.notes.push(`Target categories applied (as in My Targets): ${applyCategories.join(", ")}.`); }
        if (list.length === 1 && code === "COLLECTION" && list[0].area_count > 0) { areaTargetId = list[0].id; target.notes.push("Target areas applied (as in My Targets)."); }
        if (list.length > 1) target.notes.push(`${list.length} targets inside the period were added together.`);
      } else target.notes.push("No employee target of this type lies inside the period.");
    } else if (tt.source === "VISIT_TEMPLATE") {
      const list = await T.visitTargets(conn, { employeeId: emp, start: period.start, end: period.end, visitTypes: [tt.visitType] });
      if (list.length) {
        target.value = r3(list.reduce((a, r) => a + r.target_value, 0));
        target.refs = list.map((r) => ({ visit_target_assignment_id: r.id, value: r.target_value }));
      } else target.notes.push("No visit target assignment lies inside the period.");
    } else if (tt.source === "SCHEME") {
      const t = await M.typedTarget(conn, { schemeId: scheme.id, employeeId: emp, targetType: code, start: period.start, end: period.end });
      if (t) { target.value = r3(t.target_value); target.refs = [{ incentive_scheme_target_id: t.id }]; } else target.notes.push("No scheme target entered for this employee and period (Assignment tab → Targets).");
    }
    // BEAT: the target is the number of planned parties (set below)
  }

  // ---------------- achievement
  const exclusions = Array.isArray(cfg.exclusions) ? cfg.exclusions : [];
  const mode = SV.deductionMode(exclusions);
  switch (code) {
    case "SALES": {
      rows = await SRC.salesRows(conn, { employeeIds: ids, start: period.start, end: period.end, basis: "AMOUNT", categoryIds: applyCategories, itemIds: [] });
      detail.sales = sum(rows);
      if (mode) {
        const cn = await SV.creditNoteDeductions(conn, { employeeIds: ids, start: period.start, end: period.end, mode, categoryIds: applyCategories });
        detail.deducted = sum(cn);
        detail.deduction_mode = mode;
        rows = rows.concat(cn);
      }
      break;
    }
    case "COLLECTION": {
      rows = areaTargetId
        ? await SRC.collectionRowsInAreas(conn, { employeeIds: ids, start: period.start, end: period.end, targetId: areaTargetId })
        : await SRC.collectionRows(conn, { employeeIds: ids, start: period.start, end: period.end });
      const bounced = await SRC.bouncedAbsReceipts(conn, { employeeIds: ids, start: period.start, end: period.end });
      if (bounced.length) warnings.push(`Excluded ${bounced.length} receipt(s) whose ABS advance payment BOUNCED: ${bounced.map((b) => b.voucher_no).join(", ")}.`);
      break;
    }
    case "NEW_DISTRIBUTOR":
      rows = await SRC.newDistributorRows(conn, { employeeIds: ids, start: period.start, end: period.end, sessionOffset });
      break;
    case "DISTRIBUTOR_VISIT":
    case "RETAILER_VISIT":
    case "FARMER_VISIT": {
      const v = await SV.visitRows(conn, { employeeIds: ids, start: period.start, end: period.end, sessionOffset, visitTypes: [tt.visitType] });
      rows = v.rows; detail.visits_found = v.total_found; detail.visits_excluded = v.excluded;
      break;
    }
    case "PRODUCTIVE_VISIT": {
      const v = await SV.visitRows(conn, { employeeIds: ids, start: period.start, end: period.end, sessionOffset, outcomes: V.PRODUCTIVE_OUTCOMES });
      rows = v.rows; detail.visits_found = v.total_found; detail.visits_excluded = v.excluded;
      break;
    }
    case "FARMER_MEETING": {
      const v = await SV.visitRows(conn, { employeeIds: ids, start: period.start, end: period.end, sessionOffset, purposes: [V.FARMER_MEETING_PURPOSE] });
      rows = v.rows; detail.visits_found = v.total_found; detail.visits_excluded = v.excluded;
      break;
    }
    case "BEAT_PLAN": {
      const b = await SV.beatPlanRows(conn, { employeeIds: ids, start: period.start, end: period.end, sessionOffset });
      rows = b.rows;
      if (withTarget) {
        if (b.planned > 0) { target.value = b.planned; target.refs = [{ planned_party_days: b.planned }]; } else target.notes.push("No approved beat plan day with parties in the period.");
      }
      break;
    }
    case "ORDER_BOOKING":
      rows = await SV.approvedOrderRows(conn, { employeeIds: ids, start: period.start, end: period.end, sessionOffset });
      break;
    case "ABS_BOOKING":
      rows = await SV.absRows(conn, { employeeIds: ids, start: period.start, end: period.end, basis: "count" });
      break;
    case "CROP_WISE": {
      if (!mapping.cropIds.length) throw bad("Crop-Wise Target needs at least one crop in the scheme's crop mapping.");
      rows = await SV.salesItemRows(conn, { employeeIds: ids, start: period.start, end: period.end, cropIds: mapping.cropIds });
      if (mode) rows = rows.concat(await SV.creditNoteDeductions(conn, { employeeIds: ids, start: period.start, end: period.end, mode, cropIds: mapping.cropIds }));
      break;
    }
    case "ITEM_WISE": {
      if (!mapping.itemIds.length) throw bad("Item-Wise Target needs at least one product in the scheme's item mapping.");
      rows = await SV.salesItemRows(conn, { employeeIds: ids, start: period.start, end: period.end, itemIds: mapping.itemIds });
      if (mode) rows = rows.concat(await SV.creditNoteDeductions(conn, { employeeIds: ids, start: period.start, end: period.end, mode, itemIds: mapping.itemIds }));
      break;
    }
    case "QUANTITY_WISE": {
      if (!mapping.itemIds.length) throw bad("Quantity-Wise Target needs at least one product in the scheme's item mapping.");
      rows = await SV.salesItemRows(conn, { employeeIds: ids, start: period.start, end: period.end, basis: "QUANTITY", itemIds: mapping.itemIds });
      if (mode) rows = rows.concat(await SV.creditNoteDeductions(conn, { employeeIds: ids, start: period.start, end: period.end, mode, basis: "QUANTITY", itemIds: mapping.itemIds }));
      if ((await SV.distinctUnits(conn, mapping.itemIds)) > 1) warnings.push("The mapped items use different units; their quantities are added as they are.");
      break;
    }
    case "FIELD_DEMO":
      rows = await SV.demoRows(conn, { employeeIds: ids, start: period.start, end: period.end });
      break;
    case "OVERDUE_RECOVERY": {
      const o = await SV.overdueRecoveryRows(conn, { employeeIds: ids, start: period.start, end: period.end });
      rows = o.rows; warnings.push(...o.warnings);
      break;
    }
    default:
      throw bad(`${tt.label}: no data source.`);
  }
  let value = sum(rows);
  if (value < 0) { warnings.push(`Net achievement was ${value} (deductions above sales); counted as 0.`); value = 0; }
  return { code, label: tt.label, unit: tt.unit, target, actual: { value, rows, warnings, detail } };
};

module.exports = { resolve };

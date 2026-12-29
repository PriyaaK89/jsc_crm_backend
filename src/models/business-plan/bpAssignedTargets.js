// NEW (Dec 2026): the employee's targets from Target Management (Sales, Collection, New Distributors),
// shown read-only on the Quarterly Target Sheet as a reference. Nothing here changes a target,
// its month plan or its achievement: it only reads employee_targets (+ employee_target_months).
//
// Quarter share of a target = the sum of its month plan (equal split, or the manager's month edits)
// for the months that START inside the quarter. Yearly Rs 12,00,000 split equally -> Rs 3,00,000.
const db = require("../../config/db");
const CF = require("../../utils/targetCarryForward");
const monthsModel = require("../empTargetMonths.model");

const TYPES = ["SALE", "COLLECTION", "NEW_DISTRIBUTOR"];
const TYPE_LABEL = { SALE: "Sales", COLLECTION: "Collection", NEW_DISTRIBUTOR: "New Distributors" };
const DURATION_LABEL = { MONTHLY: "Monthly", QUARTERLY: "Quarterly", HALF_YEARLY: "Half-Yearly", YEARLY: "Yearly" };
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const day = (v) => String(v || "").slice(0, 10);

// (userId, { from, to }) -> { from, to, types: [{ target_type, label, is_count, quarter_total, targets: [...] }] }
const assignedTargetsFor = async (userId, bounds) => {
  const empty = { from: bounds.from, to: bounds.to, has_targets: false, types: [] };
  let rows;
  try {
    [rows] = await db.query(
      `SELECT et.id, et.target_type, et.duration_type, et.target_amount,
              DATE_FORMAT(et.start_date, '%Y-%m-%d') AS start_date,
              DATE_FORMAT(et.end_date, '%Y-%m-%d') AS end_date
         FROM employee_targets et
        WHERE et.user_id = ?
          AND et.target_type IN (?)
          AND et.start_date <= ? AND et.end_date >= ?
        ORDER BY CASE et.duration_type WHEN 'YEARLY' THEN 1 WHEN 'HALF_YEARLY' THEN 2 WHEN 'QUARTERLY' THEN 3 ELSE 4 END, et.start_date, et.id`,
      [userId, TYPES, bounds.to, bounds.from]
    );
  } catch (e) {
    if (e && (e.code === "ER_NO_SUCH_TABLE" || /no such table/i.test(e.message || ""))) return empty;
    throw e;
  }
  if (!rows.length) return empty;

  const overrides = await monthsModel.getOverrides(
    rows.filter((r) => CF.isMultiMonth(r.duration_type)).map((r) => r.id)
  );
  const byType = new Map();
  for (const r of rows) {
    const isCount = CF.isCountType(r.target_type);
    const slices = CF.buildSlices(day(r.start_date), day(r.end_date), r.duration_type);
    const plan = CF.buildPlan(slices, Number(r.target_amount), overrides.get(Number(r.id)) || new Map(), isCount);
    const inQuarter = plan.filter((p) => p.start_date >= bounds.from && p.start_date <= bounds.to);
    const share = inQuarter.reduce((a, p) => a + Number(p.planned_amount || 0), 0);
    const item = {
      id: Number(r.id),
      duration_type: r.duration_type,
      duration_label: DURATION_LABEL[r.duration_type] || r.duration_type,
      start_date: day(r.start_date),
      end_date: day(r.end_date),
      target_amount: isCount ? Math.round(Number(r.target_amount) || 0) : r2(r.target_amount),
      quarter_amount: isCount ? Math.round(share) : r2(share),
      quarter_months: inQuarter.map((p) => ({ label: p.label, amount: isCount ? Math.round(p.planned_amount) : r2(p.planned_amount), is_edited: p.is_edited })),
    };
    if (!byType.has(r.target_type)) byType.set(r.target_type, []);
    byType.get(r.target_type).push(item);
  }
  const types = TYPES.filter((t) => byType.has(t)).map((t) => {
    const targets = byType.get(t);
    const isCount = CF.isCountType(t);
    const total = targets.reduce((a, x) => a + x.quarter_amount, 0);
    return { target_type: t, label: TYPE_LABEL[t], is_count: isCount, quarter_total: isCount ? Math.round(total) : r2(total), targets };
  });
  return { from: bounds.from, to: bounds.to, has_targets: types.length > 0, types };
};

module.exports = { assignedTargetsFor, TYPES, TYPE_LABEL };

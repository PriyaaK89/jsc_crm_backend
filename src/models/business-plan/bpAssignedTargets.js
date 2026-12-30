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

// NEW (30 Dec 2026): the ORIGINAL assigned YEARLY targets of an employee for a financial year.
// Read exactly like GET /all-targets?duration_type=YEARLY&start_date=<FY start>&end_date=<FY end>
// (same model function, same "period overlaps the financial year" rule) and the assigned
// target_amount is used AS IT IS - never effective_target, current_month, achieved / pending
// amounts or a month-plan share. Quarterly reference = annual target / 4.
// When more than one yearly target of a type overlaps the financial year, the one covering most of
// the year is used (then the later start, then the newer target); the others are listed in `others`.
const fyBounds = (financialYear) => {
  const m = /(\d{4})/.exec(String(financialYear || "")); // same rule as bpHelpers.fyStartYear ("2026-27", "FY 2026-27")
  if (!m) return null;
  const y = Number(m[1]);
  return { from: `${y}-04-01`, to: `${y + 1}-03-31` };
};

const overlapDays = (s, e, from, to) => {
  const a = Math.max(Date.parse(s), Date.parse(from));
  const b = Math.min(Date.parse(e), Date.parse(to));
  return b >= a ? Math.round((b - a) / 86400000) + 1 : 0;
};

const yearlyAssignedFor = async (userId, financialYear) => {
  const bounds = fyBounds(financialYear);
  const blank = (t) => ({
    target_type: t,
    label: TYPE_LABEL[t],
    is_count: CF.isCountType(t),
    assigned: false,
    target_id: null,
    start_date: null,
    end_date: null,
    annual_target: 0,
    quarter_reference: 0,
    others: [],
  });
  const out = {
    financial_year: financialYear,
    from: bounds ? bounds.from : null,
    to: bounds ? bounds.to : null,
    has_targets: false,
    sales: blank("SALE"),
    collection: blank("COLLECTION"),
    new_distributor: blank("NEW_DISTRIBUTOR"),
  };
  if (!bounds || !userId) return out;

  // lazy require: the Target Management model (keeps this module light for its other users)
  const empTargetModel = require("../empTarget.model");
  let rows;
  try {
    rows = await empTargetModel.getTargetsByFilters({
      userId: Number(userId),
      durationType: "YEARLY",
      startDate: bounds.from,
      endDate: bounds.to,
    });
  } catch (e) {
    if (e && (e.code === "ER_NO_SUCH_TABLE" || /no such table/i.test(e.message || ""))) return out;
    throw e;
  }

  const key = { SALE: "sales", COLLECTION: "collection", NEW_DISTRIBUTOR: "new_distributor" };
  for (const t of TYPES) {
    const list = (rows || [])
      .filter((r) => r.target_type === t && r.duration_type === "YEARLY" && Number(r.user_id) === Number(userId))
      .map((r) => ({
        id: Number(r.id),
        start_date: day(r.start_date),
        end_date: day(r.end_date),
        target_amount: Number(r.target_amount) || 0,
        overlap: overlapDays(day(r.start_date), day(r.end_date), bounds.from, bounds.to),
      }))
      .sort((a, b) => b.overlap - a.overlap || b.start_date.localeCompare(a.start_date) || b.id - a.id);
    if (!list.length) continue;
    const isCount = CF.isCountType(t);
    const pick = list[0];
    const annual = isCount ? Math.round(pick.target_amount) : r2(pick.target_amount);
    out[key[t]] = {
      target_type: t,
      label: TYPE_LABEL[t],
      is_count: isCount,
      assigned: true,
      target_id: pick.id,
      start_date: pick.start_date,
      end_date: pick.end_date,
      annual_target: annual,
      quarter_reference: r2(annual / 4),
      others: list.slice(1).map((x) => ({ id: x.id, start_date: x.start_date, end_date: x.end_date, target_amount: isCount ? Math.round(x.target_amount) : r2(x.target_amount) })),
    };
    out.has_targets = true;
  }
  return out;
};

module.exports = { assignedTargetsFor, yearlyAssignedFor, fyBounds, TYPES, TYPE_LABEL };

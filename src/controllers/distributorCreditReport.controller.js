// controllers/distributorCreditReport.controller.js — NEW (31 Dec 2026): CRM "Distributor Credit Report"
//
// GET /reports/distributor-credit
//   report_type  ALL | STATE | DISTRICT | AREA | TERRITORY | EMPLOYEE   (default ALL)
//   Credit Amount filter: amount_basis LIMIT (credit limit set on the ledger) | OUTSTANDING (owed now)
//                         min_amount, max_amount
//   Credit Days filter:   days_basis PERIOD (credit period set on the ledger) | OVERDUE (oldest bill overdue)
//                         min_days, max_days
//   show         ALL | OVER_LIMIT | OVERDUE | WITHIN_LIMIT
//   search, group_key (the parties of one group), sort, page, limit (limit=all: every row, for Excel)
// -> { summary, groups (not for ALL), parties, pagination, as_on }
const model = require("../models/distributorCreditReport.model");
const { todayIST } = require("../utils/istDate");

const num = (v) => (v === undefined || v === null || String(v).trim() === "" ? null : Number(v));
const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : d; };

const SORTS = {
  outstanding: (a, b) => b.outstanding - a.outstanding,
  overdue: (a, b) => b.overdue_amount - a.overdue_amount || b.overdue_days - a.overdue_days,
  overdue_days: (a, b) => b.overdue_days - a.overdue_days,
  utilization: (a, b) => (b.utilization_pct ?? -1) - (a.utilization_pct ?? -1),
  credit_limit: (a, b) => b.credit_limit - a.credit_limit,
  name: (a, b) => String(a.ledger_name).localeCompare(String(b.ledger_name)),
};

exports.getDistributorCreditReport = async (req, res) => {
  try {
    const q = req.query || {};
    const type = String(q.report_type || "ALL").toUpperCase();
    if (type !== "ALL" && !model.GROUPS[type]) {
      return res.status(400).json({ success: false, message: "report_type must be ALL, STATE, DISTRICT, AREA, TERRITORY or EMPLOYEE" });
    }
    const amountBasis = String(q.amount_basis || "LIMIT").toUpperCase() === "OUTSTANDING" ? "OUTSTANDING" : "LIMIT";
    const daysBasis = String(q.days_basis || "PERIOD").toUpperCase() === "OVERDUE" ? "OVERDUE" : "PERIOD";
    const minA = num(q.min_amount), maxA = num(q.max_amount), minD = num(q.min_days), maxD = num(q.max_days);
    for (const [n, v] of [["min_amount", minA], ["max_amount", maxA], ["min_days", minD], ["max_days", maxD]]) {
      if (v !== null && !Number.isFinite(v)) return res.status(400).json({ success: false, message: `${n} must be a number` });
    }
    const show = String(q.show || "ALL").toUpperCase();
    const today = todayIST();

    let parties = await model.loadParties({ today, search: String(q.search || "").trim() });
    const amountOf = (p) => (amountBasis === "OUTSTANDING" ? p.outstanding : p.credit_limit);
    const daysOf = (p) => (daysBasis === "OVERDUE" ? p.overdue_days : p.credit_days);
    parties = parties.filter((p) =>
      (minA === null || amountOf(p) >= minA) && (maxA === null || amountOf(p) <= maxA)
      && (minD === null || daysOf(p) >= minD) && (maxD === null || daysOf(p) <= maxD)
      && (show !== "OVER_LIMIT" || p.over_limit)
      && (show !== "OVERDUE" || p.overdue_amount > 0)
      && (show !== "WITHIN_LIMIT" || (p.credit_limit > 0 && !p.over_limit)));

    const summary = model.summarize(parties);
    const groups = type === "ALL" ? null : model.groupParties(type, parties);
    let rows = parties;
    if (type !== "ALL" && q.group_key !== undefined) {
      const key = String(q.group_key);
      rows = parties.filter((p) => model.groupKeyOf(type, p) === key);
    }
    rows = [...rows].sort(SORTS[String(q.sort || "outstanding")] || SORTS.outstanding);
    const all = String(q.limit || "").toLowerCase() === "all";
    const limit = all ? Math.max(rows.length, 1) : Math.min(int(q.limit, 25), 200);
    const page = all ? 1 : int(q.page, 1);
    const start = (page - 1) * limit;
    return res.status(200).json({
      success: true,
      as_on: today,
      report_type: type,
      filters: { amount_basis: amountBasis, min_amount: minA, max_amount: maxA, days_basis: daysBasis, min_days: minD, max_days: maxD, show },
      summary,
      groups,
      parties: rows.slice(start, start + limit),
      pagination: { page, limit, total: rows.length, total_pages: Math.max(1, Math.ceil(rows.length / limit)) },
    });
  } catch (error) {
    console.error("getDistributorCreditReport error:", error);
    return res.status(500).json({ success: false, message: "Could not load the distributor credit report" });
  }
};

// controllers/agingReport.controller.js — NEW (Package Z, Dec 2026): APK "Aging Report".
//
// GET /aging-report?search=&page=1&limit=20
//     -> { summary (all parties the user may see), parties (page of the party-wise list), pagination }
// GET /aging-report?ledger_id=12            -> one party's analysis: { party, summary, bills }
// GET /aging-report?bucket=D31_60[&ledger_id=][&search=]&page=&limit=
//     -> the bills in that age group (all parties, or one party)
//
// NEW (31 Dec 2026): &state_id=&district_id= on the list / age-group calls (options: GET /dealer-list/filters)
// Buckets: NOT_DUE · D0_30 · D31_60 · D60_PLUS (days overdue past the due date; see the model).
// Which parties: the Dealer List rule (dealerList.controller resolveScope) — Admin / Super Admin
// and VIEW_ALL_DISTRIBUTORS: every party; everybody else: parties assigned (primary or additional
// employee) to him or to anybody below him. A party outside the scope answers 403.
const aging = require("../models/agingReport.model");
const { _resolveScope: resolveScope } = require("./dealerList.controller");
const { todayIST } = require("../utils/istDate");
const { employeeUserIds, positiveId, truthy } = require("../utils/teamScope"); // NEW (31 Dec 2026): employee filter
const db = require("../config/db"); // NEW (31 Dec 2026): the chosen employee's name

const int = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : d;
};

const labels = () => aging.BUCKETS.map((key) => ({ key, label: aging.BUCKET_LABELS[key] }));

exports.getAgingReport = async (req, res) => {
  try {
    const scope = await resolveScope(req);
    if (!scope) {
      return res.status(403).json({ success: false, message: "Your account is not active. Please contact admin." });
    }
    // NEW (31 Dec 2026): the CRM Aging Report page (GET /reports/aging) — VIEW_FINANCIAL_REPORT sees
    // every party there, like the Party Ledger Report. The APK route is unchanged.
    if (req.agingCrm && !scope.seesAll && scope.access && scope.access.codes.has("VIEW_FINANCIAL_REPORT")) {
      scope.seesAll = true;
      scope.userIds = null;
    }
    // NEW (31 Dec 2026): &employee_id=&include_team=1 — only the parties of that employee (and his team);
    // the employee must be inside the user's own scope
    const employeeId = positiveId(req.query.employee_id);
    const includeTeam = truthy(req.query.include_team);
    let listUserIds = scope.userIds;
    let employee = null;
    if (employeeId) {
      try {
        listUserIds = await employeeUserIds({ seesAll: scope.seesAll, teamIds: scope.userIds }, employeeId, includeTeam);
      } catch (e) {
        return res.status(e.status || 403).json({ success: false, message: e.message });
      }
      const [[u]] = await db.query("SELECT id, name FROM users WHERE id = ?", [employeeId]);
      employee = u ? { id: u.id, name: u.name, include_team: includeTeam } : { id: employeeId, include_team: includeTeam };
    }
    const today = todayIST();
    const ledgerId = req.query.ledger_id ? int(req.query.ledger_id, 0) : 0;
    const bucket = String(req.query.bucket || "").trim().toUpperCase();
    const search = String(req.query.search || "").trim();
    const page = int(req.query.page, 1);
    const limit = Math.min(int(req.query.limit, 20), aging.MAX_LIMIT);
    // NEW (31 Dec 2026): State / District filter
    const stateId = req.query.state_id ? int(req.query.state_id, 0) || null : null;
    const districtId = req.query.district_id ? int(req.query.district_id, 0) || null : null;

    if (req.query.ledger_id && !ledgerId) {
      return res.status(400).json({ success: false, message: "Invalid ledger_id" });
    }
    if (bucket && !aging.BUCKETS.includes(bucket)) {
      return res.status(400).json({ success: false, message: `bucket must be one of ${aging.BUCKETS.join(", ")}` });
    }

    // one party: its analysis (and, with bucket, only those bills)
    if (ledgerId) {
      if (!scope.seesAll && !(await aging.partyVisible(ledgerId, scope.userIds))) {
        return res.status(403).json({ success: false, message: "This party is not assigned to you or your team" });
      }
      const bills = await aging.loadBills({ today, userIds: scope.userIds, ledgerId });
      const shown = bucket ? bills.filter((b) => b.bucket === bucket) : bills;
      return res.status(200).json({
        success: true,
        as_on: today,
        buckets: labels(),
        party: bills.length
          ? { ledger_id: ledgerId, ledger_name: bills[0].ledger_name, location: bills[0].location, officer_name: bills[0].officer_name }
          : { ledger_id: ledgerId },
        summary: aging.summarize(bills),
        bucket: bucket || null,
        bills: shown.sort((a, b) => b.days_overdue - a.days_overdue || String(a.due_date).localeCompare(String(b.due_date))),
      });
    }

    const bills = await aging.loadBills({ today, userIds: listUserIds, search, stateId, districtId }); // CHANGED (31 Dec 2026): + State / District, + employee

    // one age group across the parties: the bills, oldest first
    if (bucket) {
      const inBucket = bills
        .filter((b) => b.bucket === bucket)
        .sort((a, b) => b.days_overdue - a.days_overdue || String(a.ledger_name).localeCompare(String(b.ledger_name)));
      const start = (page - 1) * limit;
      return res.status(200).json({
        success: true,
        as_on: today,
        buckets: labels(),
        bucket,
        employee, // NEW (31 Dec 2026)
        summary: aging.summarize(inBucket),
        bills: inBucket.slice(start, start + limit),
        pagination: { page, limit, total: inBucket.length, total_pages: Math.max(1, Math.ceil(inBucket.length / limit)) },
      });
    }

    // overall summary + party-wise list
    const parties = aging.byParty(bills);
    const start = (page - 1) * limit;
    return res.status(200).json({
      success: true,
      as_on: today,
      scope: scope.seesAll ? "ALL" : "TEAM",
      filters: { state_id: stateId, district_id: districtId, employee_id: employeeId, include_team: includeTeam }, // NEW (31 Dec 2026)
      employee, // NEW (31 Dec 2026): the chosen employee (null = everybody in the scope)
      buckets: labels(),
      summary: { ...aging.summarize(bills), parties: parties.length },
      parties: parties.slice(start, start + limit),
      pagination: { page, limit, total: parties.length, total_pages: Math.max(1, Math.ceil(parties.length / limit)) },
    });
  } catch (error) {
    console.error("getAgingReport error:", error);
    return res.status(500).json({ success: false, message: "Could not load the aging report" });
  }
};

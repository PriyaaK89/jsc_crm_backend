// controllers/agingReport.controller.js — NEW (Package Z, Dec 2026): APK "Aging Report".
//
// GET /aging-report?search=&page=1&limit=20
//     -> { summary (all parties the user may see), parties (page of the party-wise list), pagination }
// GET /aging-report?ledger_id=12            -> one party's analysis: { party, summary, bills }
// GET /aging-report?bucket=D31_60[&ledger_id=][&search=]&page=&limit=
//     -> the bills in that age group (all parties, or one party)
//
// Buckets: NOT_DUE · D0_30 · D31_60 · D60_PLUS (days overdue past the due date; see the model).
// Which parties: the Dealer List rule (dealerList.controller resolveScope) — Admin / Super Admin
// and VIEW_ALL_DISTRIBUTORS: every party; everybody else: parties assigned (primary or additional
// employee) to him or to anybody below him. A party outside the scope answers 403.
const aging = require("../models/agingReport.model");
const { _resolveScope: resolveScope } = require("./dealerList.controller");
const { todayIST } = require("../utils/istDate");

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
    const today = todayIST();
    const ledgerId = req.query.ledger_id ? int(req.query.ledger_id, 0) : 0;
    const bucket = String(req.query.bucket || "").trim().toUpperCase();
    const search = String(req.query.search || "").trim();
    const page = int(req.query.page, 1);
    const limit = Math.min(int(req.query.limit, 20), aging.MAX_LIMIT);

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

    const bills = await aging.loadBills({ today, userIds: scope.userIds, search });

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

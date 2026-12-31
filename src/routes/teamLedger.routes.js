// routes/teamLedger.routes.js — NEW (31 Dec 2026)
//   Team Ledgers (CRM page + APK page) and the CRM Ledger Aging Report.
//   Mounted in app.js: app.use(teamLedgerRoute)
//
// Who may use them: Admin / Super Admin, VIEW_FINANCIAL_REPORT, VIEW_ALL_DISTRIBUTORS, or a manager
// with a reporting team (somebody reports to him). Every list is scoped by the controller
// (utils/teamScope): a manager sees only his own team's employees and parties.
const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth.middleware");
const Permission = require("../models/permission.model");
const userModel = require("../models/user.model");
const { allowOwnLedgerOr } = require("../middleware/ledgerAccess.middleware");
const team = require("../controllers/teamLedger.controller");
const dealerListController = require("../controllers/dealerList.controller");
const agingReportController = require("../controllers/agingReport.controller");

const CODES = ["VIEW_FINANCIAL_REPORT", "VIEW_ALL_DISTRIBUTORS"];

// one of CODES, or somebody reports to the user
const teamOrCodes = async (req, res, next) => {
  try {
    const access = await Permission.getUserAccess(req.user.id);
    if (!access || !access.isActive) {
      return res.status(403).json({ success: false, message: "Your account is not active. Please contact admin." });
    }
    req.access = access;
    if (access.isAdmin || CODES.some((c) => access.codes.has(c))) return next();
    const ids = await userModel.getSubordinateIds(req.user.id);
    if (ids.length > 1) return next();
    return res.status(403).json({ success: false, message: "You do not have permission to perform this action" });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
};

router.get("/team-ledgers/employees", auth, teamOrCodes, team.getEmployees);
router.get("/team-ledgers/distributors", auth, teamOrCodes, team.getDistributors);
router.get("/team-ledgers/retailers", auth, teamOrCodes, team.getRetailers);
router.get("/team-ledgers/location-filters", auth, teamOrCodes, team.getLocationFilters);
// full details of one distributor: own / team ledger, or FIN / view-all (same check as the ledger report)
router.get("/team-ledgers/ledger/:ledger_id", auth, allowOwnLedgerOr(CODES), dealerListController.getPartyDetails);

// CRM Ledger Aging Report (same data and rules as the APK one; FIN sees every party here)
router.get("/reports/aging", auth, teamOrCodes, (req, res, next) => { req.agingCrm = true; next(); }, agingReportController.getAgingReport);

module.exports = router;

// NEW (31 Dec 2026): CRM Distributor Credit Report (VIEW_FINANCIAL_REPORT, like the other financial reports)
// Mounted in app.js: app.use(distributorCreditReportRoute)
const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth.middleware");
const { checkPermission } = require("../middleware/permission.middleware");
const c = require("../controllers/distributorCreditReport.controller");

router.get("/reports/distributor-credit", auth, checkPermission("VIEW_FINANCIAL_REPORT"), c.getDistributorCreditReport);

module.exports = router;

const express = require("express");
// Marketing APK features: automatic for department 2, assigned for other departments
const PM = require("../middleware/permission.middleware");
const { APK } = require("../utils/marketingAccess");

const router = express.Router();
const auth = require("../middleware/auth.middleware");
// own / team ledger, else the normal VIEW_FINANCIAL_REPORT check (field employees opening their dealers)
const { allowOwnLedgerOr } = require("../middleware/ledgerAccess.middleware");

const reportController = require("../controllers/partyLedgerReport.controller");
const partyLedgerSummaryController = require("../controllers/partyLedgerSummary.controller")
const dealerListController = require("../controllers/dealerList.controller");
const dealerReminderController = require("../controllers/dealerReminder.controller");
const agingReportController = require("../controllers/agingReport.controller"); // NEW (Package Z)

router.get( "/get-party-ledger-report", auth, allowOwnLedgerOr("VIEW_FINANCIAL_REPORT"), reportController.getPartyLedgerReport );
router.get("/get-party-ledger/summary", auth, allowOwnLedgerOr("VIEW_FINANCIAL_REPORT"), partyLedgerSummaryController.getPartyLedgerSummary);

// Dealer List (APK): the server decides the scope (all dealers / own + team), see the controller.
// Kept in this router so app.js does not change (this router is already mounted at the root).
router.get("/dealer-list", auth, PM.requireFeature(APK.DEALER_LIST, ["VIEW_ALL_DISTRIBUTORS"]), dealerListController.getDealerList);
router.get("/dealer-list/filters", auth, PM.requireFeature(APK.DEALER_LIST, ["VIEW_ALL_DISTRIBUTORS"]), dealerListController.getDealerFilters); // NEW (Dec 2026): State / District options

// Dealer List three-dot menu
// History: visits made to this dealer (own / team dealer, any dealer for VIEW_ALL_DISTRIBUTORS, admin)
router.get("/dealer-list/:ledger_id/visits", auth, PM.requireFeature(APK.DEALER_LIST, ["VIEW_ALL_DISTRIBUTORS"]), allowOwnLedgerOr([]), dealerListController.getDealerVisits);
// NEW — View Party Details (same dealer check as History)
router.get("/dealer-list/:ledger_id/party-details", auth, PM.requireFeature(APK.DEALER_LIST, ["VIEW_ALL_DISTRIBUTORS"]), allowOwnLedgerOr([]), dealerListController.getPartyDetails);
// Add Reminder / History -> Reminders (same dealer check; ledger_id from body / query)
router.post("/dealer-reminders", auth, PM.requireFeature(APK.DEALER_LIST, ["VIEW_ALL_DISTRIBUTORS"]), allowOwnLedgerOr([]), dealerReminderController.createReminder);
router.get("/dealer-reminders", auth, PM.requireFeature(APK.DEALER_LIST, ["VIEW_ALL_DISTRIBUTORS"]), allowOwnLedgerOr([]), dealerReminderController.listReminders);
// only the creator (or Admin / Super Admin) can change a reminder, checked in the controller
router.patch("/dealer-reminders/:id/status", auth, PM.requireFeature(APK.DEALER_LIST, ["VIEW_ALL_DISTRIBUTORS"]), dealerReminderController.updateStatus);

// NEW (Package Z): APK Aging Report - same feature permission and party scope as Dealer List
router.get("/aging-report", auth, PM.requireFeature(APK.DEALER_LIST, ["VIEW_ALL_DISTRIBUTORS"]), agingReportController.getAgingReport);

module.exports = router;
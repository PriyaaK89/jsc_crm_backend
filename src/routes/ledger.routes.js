const express = require("express");
const router = express.Router();
const { checkAnyPermission, checkPermission } = require("../middleware/permission.middleware");
const { createLedgerController , getLedgers, getLedgerByIdController, updateLedgerController, deleteLedgerController, getLedgerDropdown, reassignLedgerEmployee, getMyAssignedLedgers, sendLedgerCreatedWhatsapp, lookupIfsc,
  // NEW (stock-ledger)
  changeLedgerStatus, getLedgerStatusHistory, getLedgerProfile, saveLedgerChecklist, getDistributorMatches, setDistributorLink,
  getProfileRequirements,
} = require("../controllers/ledger.controller");
const auth = require("../middleware/auth.middleware");
// NEW — several employees per ledger
const { getLedgerEmployees, addLedgerEmployees, removeLedgerEmployee, setPrimaryLedgerEmployee } = require("../controllers/ledgerEmployee.controller");
const LEDGER_EMPLOYEE_EDIT = ["UPDATE_LEDGER", "MANAGE_LEDGER_EMPLOYEES"];
const LEDGER_EMPLOYEE_VIEW = ["UPDATE_LEDGER", "MANAGE_LEDGER_EMPLOYEES", "VIEW_LEDGER"];

router.post( "/create-ledger", auth, checkPermission("CREATE_LEDGER"), createLedgerController);
router.get("/get-ledgers", auth, checkAnyPermission(["VIEW_LEDGER", "VIEW_TRANSACTION", "CREATE_TRANSACTION", "VIEW_FINANCIAL_REPORT", "VIEW_DISTRIBUTOR"]), getLedgers);
router.get("/getLedgerDetailsById/:id", auth,  getLedgerByIdController);
router.put("/update_ledger/:id", auth, checkPermission("UPDATE_LEDGER"), updateLedgerController);
router.delete("/delete_ledger/:id", auth, checkPermission("DELETE_LEDGER"), deleteLedgerController);
router.get( "/ledger-dropdown",auth, getLedgerDropdown );
router.put("/reassign-ledger", auth, checkPermission("UPDATE_LEDGER"), reassignLedgerEmployee);
router.get("/get-my-assigned-ledgers", auth, getMyAssignedLedgers);
// NEW — ledger employee assignments (primary + additional employees)
router.get("/ledger-employees/:ledgerId", auth, checkAnyPermission(LEDGER_EMPLOYEE_VIEW), getLedgerEmployees);
router.post("/ledger-employees/:ledgerId", auth, checkAnyPermission(LEDGER_EMPLOYEE_EDIT), addLedgerEmployees);
router.put("/ledger-employees/:ledgerId/primary", auth, checkAnyPermission(LEDGER_EMPLOYEE_EDIT), setPrimaryLedgerEmployee);
router.delete("/ledger-employees/:ledgerId/:userId", auth, checkAnyPermission(LEDGER_EMPLOYEE_EDIT), removeLedgerEmployee);
router.post( "/:ledgerId/send-whatsapp", auth, checkAnyPermission(["CREATE_LEDGER", "UPDATE_LEDGER"]), sendLedgerCreatedWhatsapp);
router.get("/ifsc/:ifsc", auth, lookupIfsc);

// NEW (stock-ledger) — ledger status (CRM + APK), profile / document checklist, onboarding link.
// Admin / Super Admin always pass.
router.patch("/ledgers/:id/status", auth, checkPermission("MANAGE_LEDGER_STATUS"), changeLedgerStatus);
router.get("/ledgers/:id/status-history", auth, checkAnyPermission(["VIEW_LEDGER", "UPDATE_LEDGER", "MANAGE_LEDGER_STATUS"]), getLedgerStatusHistory);
router.get("/ledgers/:id/profile", auth, checkAnyPermission(["VIEW_LEDGER", "CREATE_LEDGER", "UPDATE_LEDGER", "MANAGE_LEDGER_DOCUMENTS"]), getLedgerProfile);
router.put("/ledgers/:id/document-checklist", auth, checkPermission("MANAGE_LEDGER_DOCUMENTS"), saveLedgerChecklist);
router.get("/ledgers/:id/distributor-matches", auth, checkAnyPermission(["UPDATE_LEDGER", "MANAGE_LEDGER_DOCUMENTS"]), getDistributorMatches);
router.put("/ledgers/:id/distributor-link", auth, checkPermission("MANAGE_LEDGER_DOCUMENTS"), setDistributorLink);
router.get("/ledger-profile-requirements", auth, checkAnyPermission(["CREATE_LEDGER", "UPDATE_LEDGER", "VIEW_LEDGER", "MANAGE_LEDGER_DOCUMENTS"]), getProfileRequirements);

module.exports = router;
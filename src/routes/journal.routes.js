const express = require("express");
const router = express.Router();
const { checkPermission } = require("../middleware/permission.middleware");
const journalController = require("../controllers/journal.controller");
const auth = require("../middleware/auth.middleware");

router.post("/create-journal", auth, checkPermission("CREATE_TRANSACTION"), journalController.createJournal);
router.get( "/ledger-dropdown", auth, journalController.getJournalLedgerDropdown );
const { editBillAddBack } = require("../middleware/editBillAddBack.middleware"); // NEW (31 Dec 2026): Full Edit of an active voucher
router.get( "/get-journal-bill-references/:ledgerId", auth, editBillAddBack("sales_bill_references", (r) => r.params.ledgerId, { mixed: true }), journalController.getBillReferences ); // CHANGED (31 Dec 2026): + edit add-back
router.get( "/journal-invoice/print/:id", auth, journalController.getJournalVoucher );
router.get( "/get-journal-invoice/:id", auth, journalController.getJournalInvoice);

module.exports = router;

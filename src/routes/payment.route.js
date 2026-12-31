const express = require("express");
const router = express.Router();
const { checkPermission } = require("../middleware/permission.middleware");
const paymentController = require("../controllers/payment.controller");
const auth = require("../middleware/auth.middleware");
const upload = require("../middleware/upload.middleware");

router.post( "/create-payment", auth, checkPermission("CREATE_TRANSACTION"),  upload.single("attachment"), paymentController.createPayment);
router.get( "/bank-ledger-dropdown", auth, paymentController.getPaymentAccountDropdown );
const { editBillAddBack } = require("../middleware/editBillAddBack.middleware"); // NEW (31 Dec 2026): Full Edit of an active voucher
router.get( "/bill-references/:ledgerId", auth, editBillAddBack("purchase_bill_references", (r) => r.params.ledgerId), paymentController.getBillReferences); // CHANGED (31 Dec 2026): + edit add-back
router.get("/payment-invoice/print/:id", auth,  paymentController.getPaymentVoucher );

module.exports = router;

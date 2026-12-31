const express = require("express");
// Marketing APK features: automatic for department 2, assigned for other departments
const PM = require("../middleware/permission.middleware");
const { APK } = require("../utils/marketingAccess");
const router = express.Router();
const { checkPermission } = require("../middleware/permission.middleware");
const receiptController = require("../controllers/receipt.controller");
const upload = require("../middleware/upload.middleware");
const auth = require("../middleware/auth.middleware");

router.post( "/createReceipt", auth, checkPermission("CREATE_TRANSACTION"),  upload.single("attachment"), receiptController.createReceipt );
const { editBillAddBack } = require("../middleware/editBillAddBack.middleware"); // NEW (31 Dec 2026): Full Edit of an active voucher
router.get( "/getPendingBills/:ledgerId",auth, editBillAddBack("sales_bill_references", (r) => r.params.ledgerId), receiptController.getPendingBills); // CHANGED (31 Dec 2026): + edit add-back
router.get( "/get-receipt-invoice/:id",auth, receiptController.getReceiptInvoice);
// routes/receipt.routes.js
router.post("/:id/send-receipt-whatsapp",auth, receiptController.sendReceiptWhatsapp);
router.get("/my-receipts", auth, PM.requireFeature(APK.RECEIPT, ["CREATE_TRANSACTION"]), receiptController.getMyReceiptHistory);

module.exports = router;
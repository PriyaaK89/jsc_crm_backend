// NEW — APK "My Order History" (Credit Note + Requested Orders tabs).
// Sales and Receipt tabs keep using /sale/my-orders and /my-receipts.
const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth.middleware");
const PM = require("../middleware/permission.middleware");
const { APK } = require("../utils/marketingAccess");
const c = require("../controllers/myHistory.controller");

router.get("/my-credit-notes", auth, PM.requireFeature(APK.CREDIT_NOTE, ["CREATE_TRANSACTION"]), c.getMyCreditNoteHistory);
// own requests only (the employee comes from the token) - no extra permission needed
router.get("/my-requested-orders", auth, c.getMyRequestedOrders);

module.exports = router;

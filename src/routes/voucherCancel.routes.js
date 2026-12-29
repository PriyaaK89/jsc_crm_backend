// NEW (Dec 2026): Tally-like voucher cancellation. Needs CANCEL_VOUCHER, or DELETE_TRANSACTION
// (the permission of the old cancel button); Admin / Super Admin always pass.
const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth.middleware");
const { checkAnyPermission } = require("../middleware/permission.middleware");
const c = require("../controllers/voucher/voucherCancel.controller");

const CAN_CANCEL = checkAnyPermission(["CANCEL_VOUCHER", "DELETE_TRANSACTION"]);

router.get("/voucher-cancellations", auth, CAN_CANCEL, c.list);
router.get("/vouchers/:type/:id/cancel-preview", auth, CAN_CANCEL, c.preview);
router.post("/vouchers/:type/:id/cancel", auth, CAN_CANCEL, c.cancel);
router.get("/vouchers/:type/:id/cancellation", auth, CAN_CANCEL, c.getCancellation);

module.exports = router;

// NEW (31 Dec 2026): edit the details of a CANCELLED voucher (EDIT_CANCELLED_VOUCHER; Admin / Super Admin
// always pass). Active vouchers cannot be edited. Mounted in app.js: app.use(voucherEditRoute)
const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth.middleware");
const { checkPermission, checkAnyPermission } = require("../middleware/permission.middleware");
const c = require("../controllers/voucher/voucherEdit.controller");

// CHANGED (31 Dec 2026): cancelled vouchers EDIT_CANCELLED_VOUCHER, active vouchers EDIT_ACTIVE_VOUCHER (checked per voucher)
const CAN_EDIT = checkAnyPermission(["EDIT_CANCELLED_VOUCHER", "EDIT_ACTIVE_VOUCHER"]);
// const CAN_EDIT = checkPermission("EDIT_CANCELLED_VOUCHER");

router.get("/vouchers/:type/:id/edit-details", auth, CAN_EDIT, c.getForm);
router.post("/vouchers/:type/:id/edit-details", auth, CAN_EDIT, c.save);
router.get("/vouchers/:type/:id/edit-history", auth, CAN_EDIT, c.history);

module.exports = router;

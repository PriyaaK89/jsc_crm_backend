// NEW (31 Dec 2026): FULL edit of a CANCELLED voucher (EDIT_CANCELLED_VOUCHER; Admin / Super Admin always pass).
// Mounted in app.js: app.use(voucherRepostRoute)
const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth.middleware");
const upload = require("../middleware/upload.middleware");
const { checkPermission, checkAnyPermission } = require("../middleware/permission.middleware");
const c = require("../controllers/voucher/voucherRepost.controller");

// CHANGED (31 Dec 2026): cancelled vouchers EDIT_CANCELLED_VOUCHER, active vouchers EDIT_ACTIVE_VOUCHER
// (which one applies is checked per voucher in voucherRepost.service)
const CAN_EDIT = checkAnyPermission(["EDIT_CANCELLED_VOUCHER", "EDIT_ACTIVE_VOUCHER"]);
// const CAN_EDIT = checkPermission("EDIT_CANCELLED_VOUCHER");

// the same file fields as each create route
const FILES = {
  SALES: upload.fields([{ name: "dispatch_doc_image", maxCount: 1 }, { name: "bill_t_image", maxCount: 1 }]),
  PURCHASE: upload.fields([{ name: "bill_t_image", maxCount: 1 }, { name: "dispatch_doc_image", maxCount: 1 }]),
  CREDIT_NOTE: upload.fields([{ name: "bill_t_image", maxCount: 1 }, { name: "dispatch_doc_image", maxCount: 1 }]),
  DEBIT_NOTE: upload.fields([{ name: "bill_t_image", maxCount: 1 }, { name: "dispatch_doc_image", maxCount: 1 }]),
  RECEIPT: upload.single("attachment"),
  PAYMENT: upload.single("attachment"),
};
const files = (req, res, next) => {
  const t = String(req.params.type || "").toUpperCase();
  const mw = FILES[t];
  return mw ? mw(req, res, next) : next(); // JOURNAL / CONTRA: JSON body
};

router.get("/vouchers/:type/:id/full-edit-form", auth, CAN_EDIT, c.getForm);
router.post("/vouchers/:type/:id/full-edit", auth, CAN_EDIT, files, c.save);

module.exports = router;

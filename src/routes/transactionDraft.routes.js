// routes/transactionDraft.routes.js — NEW (transaction drafts, Dec 2026)
// Drafts of Sale, Purchase, Credit Note, Debit Note, Receipt, Payment, Contra and Journal.
// Permissions (Permission Management, module "Transaction Drafts"): see services/drafts/draftPermissions.js.
// Admin / Super Admin pass. Ownership (own drafts, or all with MANAGE_ALL_TRANSACTION_DRAFTS)
// is checked again in the service on every call.
const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth.middleware");
const { checkAnyPermission } = require("../middleware/permission.middleware");
const { DRAFT_ROUTE_PERMISSIONS: NEED } = require("../services/drafts/draftPermissions");
const upload = require("../middleware/upload.middleware");
const c = require("../controllers/transactionDraft.controller");

const draftFiles = upload.fields([
  { name: "bill_t_image", maxCount: 1 },
  { name: "dispatch_doc_image", maxCount: 1 },
  { name: "attachment", maxCount: 1 },
]);

router.get("/transaction-drafts", auth, checkAnyPermission(NEED.read), c.listDrafts);
router.get("/transaction-drafts/:id", auth, checkAnyPermission(NEED.read), c.getDraft);
router.post("/transaction-drafts", auth, checkAnyPermission(NEED.create), draftFiles, c.createDraft);
router.put("/transaction-drafts/:id", auth, checkAnyPermission(NEED.edit), draftFiles, c.updateDraft);
router.delete("/transaction-drafts/:id", auth, checkAnyPermission(NEED.delete), c.discardDraft);

module.exports = router;

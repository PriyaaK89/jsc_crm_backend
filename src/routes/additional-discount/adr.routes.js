// /additional-discount — Additional Discount request & approval (mounted in app.js).
//
// Every route: login (auth.middleware) + active account. Admin / Super Admin pass every
// permission check, as everywhere in the CRM. Record-level rules (own / team / the RSM of the
// requester's reporting line / final approvers) are enforced in the controllers and services.
//
//   VIEW_ADDITIONAL_DISCOUNT            own requests (CREATE implies it)
//   CREATE_ADDITIONAL_DISCOUNT          create, submit, reply, own drafts
//   EDIT_ADDITIONAL_DISCOUNT            edit own DRAFT / CLARIFICATION requests
//   CANCEL_ADDITIONAL_DISCOUNT          cancel any open request, or the unused balance of an approved one
//   RSM_APPROVE_ADDITIONAL_DISCOUNT     see the RSM-stage queue of all requests (the RSM of the
//                                       reporting line acts without it)
//   FINAL_APPROVE_ADDITIONAL_DISCOUNT   final decision
//   VIEW_ALL_ADDITIONAL_DISCOUNT        every request
//   VIEW_TEAM_ADDITIONAL_DISCOUNT       requests of the reporting team
//   VIEW_ADDITIONAL_DISCOUNT_REPORTS    reports (company-wide)
//   MANAGE_ADDITIONAL_DISCOUNT_SETTINGS settings, reasons, manual daily job
const express = require("express");
const router = express.Router();
const auth = require("../../middleware/auth.middleware");
const upload = require("../../middleware/upload.middleware");
const { checkPermission, checkAnyPermission } = require("../../middleware/permission.middleware");
const Permission = require("../../models/permission.model");
const requests = require("../../controllers/additional-discount/adrRequest.controller");
const approvals = require("../../controllers/additional-discount/adrApproval.controller");
const reports = require("../../controllers/additional-discount/adrReport.controller");
const settings = require("../../controllers/additional-discount/adrSettings.controller");
const { isAdrBlockedDesignation, getDesignation } = require("../../utils/designationRules"); // NEW (crm11)

const activeUser = async (req, res, next) => {
  try {
    const access = await Permission.getUserAccess(req.user.id);
    if (!access || !access.isActive) return res.status(403).json({ success: false, message: "Your account is not active. Please contact admin." });
    req.access = access;
    return next();
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

const CREATE = "CREATE_ADDITIONAL_DISCOUNT";
const EDIT = "EDIT_ADDITIONAL_DISCOUNT";
const SETTINGS = "MANAGE_ADDITIONAL_DISCOUNT_SETTINGS";
const files = upload.fields([
  { name: "files", maxCount: 10 },
  { name: "file", maxCount: 1 },
]);

router.use(auth, activeUser);

// NEW (crm11) — Sales Officer and Field Assistant (job_roles.name) cannot use the Additional
// Discount module, whatever permissions they hold. Admin / Super Admin are not affected.
// Kept open for them: the two "Sales screens" routes the existing Sales Order page uses to
// apply an already-approved discount (/eligible, /sales/:saleId) — the sales order flow is
// unchanged.
const SALES_SCREEN = (p) => p === "/eligible" || /^\/sales\/[^/]+$/.test(p);
router.use(async (req, res, next) => {
  try {
    if (req.access && req.access.isAdmin) return next();
    if (SALES_SCREEN(req.path)) return next();
    const designation = await getDesignation(req.user.id);
    if (isAdrBlockedDesignation(designation)) {
      return res.status(403).json({
        success: false,
        code: "ADR_NOT_FOR_DESIGNATION",
        message: `Additional Discount is not available for the ${designation} designation.`,
      });
    }
    return next();
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// access summary, masters
router.get("/me", requests.me);
router.get("/form-data", requests.formData);
router.get("/parties", checkAnyPermission([CREATE, EDIT]), requests.parties);
router.get("/products", checkAnyPermission([CREATE, EDIT]), requests.products);
router.get("/eligible-orders", checkAnyPermission([CREATE, EDIT]), requests.eligibleOrders); // NEW (crm9)
router.post("/calculate", checkAnyPermission([CREATE, EDIT, "FINAL_APPROVE_ADDITIONAL_DISCOUNT"]), requests.calculate);

// dashboard, reports, utilization
router.get("/dashboard", reports.dashboard);
router.get("/reports", reports.reportList);
router.get("/reports/:key", reports.report);
router.get("/utilization", reports.utilization);
router.get("/parties/:ledgerId/history", reports.partyHistory);

// Sales screens
router.get("/eligible", reports.eligible);
router.get("/sales/:saleId", reports.saleLines);

// approval matrix, routing
router.get("/approval-matrix", approvals.matrix);
router.get("/routing-preview", approvals.routingPreview);

// requests
router.get("/requests", requests.list);
router.post("/requests", checkPermission(CREATE), requests.create);
router.get("/requests/:id", requests.detail);
router.put("/requests/:id", checkAnyPermission([CREATE, EDIT]), requests.update);
router.post("/requests/:id/submit", checkPermission(CREATE), requests.submit);
router.post("/requests/:id/reply", files, requests.reply);
router.post("/requests/:id/cancel", requests.cancel);
router.get("/requests/:id/history", requests.history);
router.get("/requests/:id/utilization", requests.utilization);
router.post("/requests/:id/attachments", files, requests.addAttachments);
router.delete("/requests/:id/attachments/:attachmentId", requests.removeAttachment);

// decisions
router.post("/requests/:id/rsm-decision", approvals.rsmDecision);
router.post("/requests/:id/final-decision", checkPermission("FINAL_APPROVE_ADDITIONAL_DISCOUNT"), approvals.finalDecision);
router.post("/requests/:id/credit-review", approvals.creditReview);

// settings
router.get("/settings", checkPermission(SETTINGS), settings.get);
router.put("/settings", checkPermission(SETTINGS), settings.update);
router.post("/settings/reasons", checkPermission(SETTINGS), settings.addReason);
router.put("/settings/reasons/:reasonId", checkPermission(SETTINGS), settings.updateReason);
router.post("/jobs/run", checkPermission(SETTINGS), settings.runJob);

module.exports = router;
// NEW — Distributor Agreement request / approval (see controllers/agreementRequest.controller.js)
const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth.middleware");
const { checkPermission, checkAnyPermission } = require("../middleware/permission.middleware");
const c = require("../controllers/agreementRequest.controller");

// employee (APK): own onboarded distributors (creator check in the controller)
router.post("/distributor-agreement-requests", auth, c.submitRequest);
router.get("/distributor-agreement-requests/my", auth, c.getMyDistributors);
router.get("/distributor-agreement-requests/distributor/:distributorId", auth, c.getDistributorStatus);

// approvers (React) - Admin / Super Admin pass every check
router.get(
  "/distributor-agreement-requests",
  auth,
  checkAnyPermission(["APPROVE_DISTRIBUTOR_AGREEMENT", "VIEW_DISTRIBUTOR_AGREEMENT", "VIEW_DISTRIBUTOR"]),
  c.listRequests,
);
router.get("/distributor-agreement-requests/:id", auth, c.getRequest); // own or viewer (controller)
router.patch("/distributor-agreement-requests/:id/approve", auth, checkPermission("APPROVE_DISTRIBUTOR_AGREEMENT"), c.approveRequest);
router.patch("/distributor-agreement-requests/:id/reject", auth, checkPermission("APPROVE_DISTRIBUTOR_AGREEMENT"), c.rejectRequest);

// Approved Distributors list (only finally approved agreement requests)
router.get(
  "/approved-distributors",
  auth,
  checkAnyPermission(["APPROVE_DISTRIBUTOR_AGREEMENT", "VIEW_DISTRIBUTOR_AGREEMENT", "VIEW_DISTRIBUTOR"]),
  c.listApprovedDistributors,
);

module.exports = router;

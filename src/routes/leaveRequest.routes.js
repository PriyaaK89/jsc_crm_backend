const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth.middleware");
const { checkPermission, checkAnyPermission } = require("../middleware/permission.middleware");
const c = require("../controllers/leaveRequest.controller");

// employee (APK) - leave is open to every logged-in employee; the request is always the caller's own
router.post("/leave-requests", auth, c.createLeaveRequest);
router.get("/leave-requests/my", auth, c.getMyLeaveRequests);
router.patch("/leave-requests/:id/cancel", auth, c.cancelLeaveRequest);

// approvers (React) - Admin / Super Admin pass every check
router.get("/leave-requests", auth, checkAnyPermission(["VIEW_LEAVE_REQUEST", "APPROVE_LEAVE_REQUEST"]), c.listLeaveRequests);
router.get("/leave-requests/:id", auth, c.getLeaveRequest); // own request, or a viewer (checked in the controller)
router.patch("/leave-requests/:id/approve", auth, checkPermission("APPROVE_LEAVE_REQUEST"), c.approveLeaveRequest);
router.patch("/leave-requests/:id/reject", auth, checkPermission("APPROVE_LEAVE_REQUEST"), c.rejectLeaveRequest);

module.exports = router;

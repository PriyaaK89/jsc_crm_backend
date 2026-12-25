// routes/holidayAttendance.routes.js — NEW (Package X): holiday attendance permission requests
const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth.middleware");
const { checkAnyPermission, checkPermission } = require("../middleware/permission.middleware");
const c = require("../controllers/holidayAttendance.controller");

// employee
router.get("/holiday-attendance/holidays", auth, c.listHolidays);
router.post("/holiday-attendance-requests", auth, c.createRequest);
router.get("/holiday-attendance-requests/my", auth, c.myRequests);
router.get("/holiday-attendance-requests/access", auth, c.access);
router.patch("/holiday-attendance-requests/:id/cancel", auth, c.cancelRequest);

// approver (Admin / Super Admin pass automatically)
router.get("/holiday-attendance-requests", auth, checkAnyPermission(["VIEW_HOLIDAY_ATTENDANCE", "APPROVE_HOLIDAY_ATTENDANCE"]), c.listRequests);
router.get("/holiday-attendance-requests/:id", auth, c.getRequest); // own request, or a viewer (checked in the controller)
router.patch("/holiday-attendance-requests/:id/approve", auth, checkPermission("APPROVE_HOLIDAY_ATTENDANCE"), c.approveRequest);
router.patch("/holiday-attendance-requests/:id/reject", auth, checkPermission("APPROVE_HOLIDAY_ATTENDANCE"), c.rejectRequest);

module.exports = router;

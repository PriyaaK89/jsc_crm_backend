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
// CHANGED (Dec 2026): reporting managers may also list / decide their team's requests, so the
// permission is checked in the controller (permission holders: every request; managers: their team)
router.get("/holiday-attendance-requests", auth, c.listRequests);
router.get("/holiday-attendance-requests/:id", auth, c.getRequest); // own request, or a viewer (checked in the controller)
router.patch("/holiday-attendance-requests/:id/approve", auth, c.approveRequest);
router.patch("/holiday-attendance-requests/:id/reject", auth, c.rejectRequest);

module.exports = router;

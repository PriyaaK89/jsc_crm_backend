// NEW (crm10) — Day-End activity summary (APK Day Over)
const express = require("express");
const auth = require("../middleware/auth.middleware");
const controller = require("../controllers/dayEndSummary.controller");

const router = express.Router();

// own data only (employee from the token); Marketing Department checked in the controller
router.get("/day-end-summary", auth, controller.getDayEndSummary);

module.exports = router;

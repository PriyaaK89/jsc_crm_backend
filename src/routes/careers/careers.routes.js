// NEW (careers) — CRM Career & Recruitment APIs. Mounted in app.js at /careers.
// Every route needs a login (existing auth middleware) and a Recruitment permission
// (existing permission middleware; Admin / Super Admin always pass).
const express = require("express");
const auth = require("../../middleware/auth.middleware");
const { checkPermission, checkAnyPermission } = require("../../middleware/permission.middleware");
const jobs = require("../../controllers/careers/jobOpening.controller");
const apps = require("../../controllers/careers/jobApplication.controller");
const { PERM } = require("../../services/careers/careerRules");

const router = express.Router();

const ANY_CAREER = Object.values(PERM);
const SEE_JOBS = [PERM.VIEW_JOBS, PERM.MANAGE_JOBS, PERM.DELETE_JOBS];

router.get("/meta", auth, checkAnyPermission(ANY_CAREER), jobs.meta);

// job openings
router.get("/jobs", auth, checkAnyPermission(SEE_JOBS), jobs.list);
router.post("/jobs", auth, checkPermission(PERM.MANAGE_JOBS), jobs.create);
router.get("/jobs/:id", auth, checkAnyPermission(SEE_JOBS), jobs.detail);
router.put("/jobs/:id", auth, checkPermission(PERM.MANAGE_JOBS), jobs.update);
router.patch("/jobs/:id/status", auth, checkPermission(PERM.MANAGE_JOBS), jobs.setStatus);
router.delete("/jobs/:id", auth, checkPermission(PERM.DELETE_JOBS), jobs.remove);
router.get("/jobs/:id/applications", auth, checkPermission(PERM.VIEW_APPS), apps.listForJob);

// applications
router.get("/applications", auth, checkPermission(PERM.VIEW_APPS), apps.list);
router.get("/applications/:id", auth, checkPermission(PERM.VIEW_APPS), apps.detail);
router.patch("/applications/:id/status", auth, checkPermission(PERM.MANAGE_APPS), apps.setStatus);
router.get("/applications/:id/resume", auth, checkPermission(PERM.VIEW_APPS), apps.resume);

module.exports = router;

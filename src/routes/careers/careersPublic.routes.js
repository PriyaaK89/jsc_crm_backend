// NEW (careers) — public Career APIs for the jsc-eweb website. No login.
// Mounted in app.js at /public/careers.
//   GET  /public/careers/jobs        live jobs (published, not deleted, deadline not passed)
//   GET  /public/careers/jobs/:id    one live job with its description
//   POST /public/careers/apply       application with resume (multipart/form-data)
// Nothing here returns MinIO keys, bucket names or file links.
const express = require("express");
const multer = require("multer");
const jobs = require("../../controllers/careers/jobOpening.controller");
const apps = require("../../controllers/careers/jobApplication.controller");
const R = require("../../services/careers/careerRules");

const router = express.Router();

// per-IP limit, checked before the file is read
const applyLimit = (req, res, next) => {
  if (R.takeApplySlot(R.clientIp(req))) return next();
  return res.status(429).json({
    success: false,
    message: "Too many applications from your network. Please try again after some time.",
    code: "TOO_MANY_REQUESTS",
  });
};

// resume in memory (like the rest of the CRM), one file; the controller checks type and content
const resumeUpload = (req, res, next) =>
  multer({
    storage: multer.memoryStorage(),
    // the application form sends up to 24 text fields + 1 resume
    limits: { fileSize: R.resumeMaxBytes(), files: 1, fields: 40, fieldSize: 16 * 1024, parts: 45 },
  }).single("resume")(req, res, (err) => {
    if (!err) return next();
    console.error("[careers] upload error:", err.code, err.message);
    const max = Math.round(R.resumeMaxBytes() / 1024 / 1024);
    const message = err.code === "LIMIT_FILE_SIZE"
      ? `The resume must be ${max} MB or smaller`
      : err.code === "LIMIT_UNEXPECTED_FILE" || err.code === "LIMIT_FILE_COUNT"
        ? "Attach one resume file only"
        : "The form could not be read. Please try again.";
    return res.status(400).json({ success: false, message, code: "RESUME_INVALID", errors: { resume: message } });
  });

router.get("/jobs", jobs.publicList);
router.get("/jobs/:id", jobs.publicDetail);
router.post("/apply", applyLimit, resumeUpload, apps.apply);

module.exports = router;
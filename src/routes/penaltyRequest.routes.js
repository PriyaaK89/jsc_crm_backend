// NEW (crm11) — Penalty Requests (APK): Report -> Employee response -> Independent review.
// Every route needs a login; who may do what is checked in the controller (see its header).
const express = require("express");
const multer = require("multer");
const auth = require("../middleware/auth.middleware");
const c = require("../controllers/penaltyRequest.controller");
const R = require("../services/penaltyRules");

const router = express.Router();

// evidence: memory storage like the rest of the CRM, at most 3 files of 750 KB
const evidenceUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: R.EVIDENCE_MAX_BYTES, files: R.EVIDENCE_MAX_FILES },
}).fields([{ name: "evidence", maxCount: R.EVIDENCE_MAX_FILES }]);

// multer errors (too many files / too large) as clear 400 messages
const evidenceGuard = (req, res, next) =>
  evidenceUpload(req, res, (err) => {
    if (!err) return next();
    const message = err.code === "LIMIT_UNEXPECTED_FILE" || err.code === "LIMIT_FILE_COUNT"
      ? `At most ${R.EVIDENCE_MAX_FILES} evidence files can be attached`
      : err.code === "LIMIT_FILE_SIZE"
        ? "An evidence file is larger than 750 KB"
        : "The evidence files could not be read";
    return res.status(400).json({ success: false, message, code: "EVIDENCE_INVALID" });
  });

router.get("/penalty-requests/meta", auth, c.meta);
router.get("/penalty-requests/employees", auth, c.employees);
router.get("/penalty-requests", auth, c.list);
router.post("/penalty-requests", auth, evidenceGuard, c.create);
router.get("/penalty-requests/:id", auth, c.detail);
router.post("/penalty-requests/:id/respond", auth, c.respond);
router.get("/penalty-requests/:id/reviewers", auth, c.reviewers);
router.post("/penalty-requests/:id/assign", auth, c.assign);
router.post("/penalty-requests/:id/decide", auth, c.decide);
router.post("/penalty-requests/:id/withdraw", auth, c.withdraw);
router.get("/penalty-requests/:id/whatsapp", auth, c.whatsapp);
router.post("/penalty-requests/:id/whatsapp-opened", auth, c.whatsappOpened);

module.exports = router;

// NEW (Dec 2026 - Package HR): saved drafts for Offer / Joining Letters and the Create User form.
const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth.middleware");
const { checkPermission } = require("../middleware/permission.middleware");
const c = require("../controllers/hrDraft.controller");

// Offer / Joining Letter drafts (one per employee per letter) - same permission as the letter pages
router.get("/hr-drafts/letters/:draft_type/:employee_id", auth, checkPermission("hr_letter_manage"), c.getLetterDraft);
router.put("/hr-drafts/letters/:draft_type/:employee_id", auth, checkPermission("hr_letter_manage"), c.saveLetterDraft);
router.post("/hr-drafts/letters/:draft_type/:employee_id/downloaded", auth, checkPermission("hr_letter_manage"), c.markLetterDownloaded);
router.delete("/hr-drafts/letters/:draft_type/:employee_id", auth, checkPermission("hr_letter_manage"), c.deleteLetterDraft);

// Create User drafts - same permission as creating a user
router.get("/hr-drafts/create-user", auth, checkPermission("CREATE_USER"), c.listUserDrafts);
router.post("/hr-drafts/create-user", auth, checkPermission("CREATE_USER"), c.createUserDraft);
router.get("/hr-drafts/create-user/:id", auth, checkPermission("CREATE_USER"), c.getUserDraft);
router.put("/hr-drafts/create-user/:id", auth, checkPermission("CREATE_USER"), c.updateUserDraft);
router.delete("/hr-drafts/create-user/:id", auth, checkPermission("CREATE_USER"), c.deleteUserDraft);

module.exports = router;

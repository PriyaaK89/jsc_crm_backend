const express = require("express");
// Marketing APK features: automatic for department 2, assigned for other departments
const PM = require("../middleware/permission.middleware");
const { APK } = require("../utils/marketingAccess");
const router = express.Router();
const { checkPermission } = require("../middleware/permission.middleware");
const visitTargetController = require("../controllers/visitTarget.controller");
const auth = require("../middleware/auth.middleware");
const { createTarget} = require("../controllers/visitTarget.controller");
const { getMyTargets} = require("../controllers/visitTarget.controller");

router.post("/create-target", auth, checkPermission("CREATE_TARGET"), createTarget);
router.get("/my-targets", auth, PM.requireFeature(APK.TARGETS, ["VIEW_TARGET"]), getMyTargets);

module.exports = router;
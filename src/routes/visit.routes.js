const express = require("express");
// Marketing APK features: automatic for department 2, assigned for other departments
const PM = require("../middleware/permission.middleware");
const { APK } = require("../utils/marketingAccess");
const router = express.Router();
const { checkPermission, checkPermissionOrSelf } = require("../middleware/permission.middleware");
const {
  createVisit, getVisits, getMyVisits, getTodayVisit, getTodayVisitCount,
  getVisitReport, getHierarchyVisits, getUsersBySelectedLevel,
  getUserVisitDetails, getMyVisitSummary, getMyVisitDetailsById, getFollowUpVisits
} = require("../controllers/visit.controller");
const { setVisitVerification, getVisitVerificationHistory } = require("../controllers/visitVerification.controller");
const upload = require("../middleware/upload.middleware");
const auth = require("../middleware/auth.middleware");

// router.post("/upload-visit",auth,upload.single("image"), createVisit);
router.post(
  "/upload-visit",
  auth,
  PM.requireFeature(APK.VISITS),
  upload.fields([
    { name: "image", maxCount: 1 },
    { name: "shop_image", maxCount: 1 },
    { name: "document_image", maxCount: 1 }
  ]),
  createVisit
);
router.get("/get-emp-visit", auth, checkPermission("VIEW_VISIT_REPORT"), getVisits);
router.get("/my-visits", auth, PM.requireFeature(APK.VISITS), getMyVisits);
router.get("/my-today-visit", auth, getTodayVisit);
router.get("/get-my-todayVisitCount", auth, getTodayVisitCount);
router.get( "/get-visit-report-summary", auth, checkPermission("VIEW_VISIT_REPORT"), getVisitReport );
router.get("/hierarchy-visits", auth, PM.checkPermissionOrTeam(["VIEW_VISIT_REPORT"], "user_id", { selfForAll: false, allowWithoutTarget: true }), getHierarchyVisits );
router.get( "/users-by-level", auth, getUsersBySelectedLevel);
router.get( "/get-hierarchy-visits/:userId", auth, PM.checkPermissionOrTeam(["VIEW_VISIT_REPORT"], "userId"), getUserVisitDetails);

router.get("/my-visit-summary", auth, getMyVisitSummary);
router.get("/my-visits/:id", auth, PM.requireFeature(APK.VISITS), getMyVisitDetailsById);
router.get("/follow-up-visits", auth, PM.requireFeature(APK.VISITS), getFollowUpVisits);

// Visit verification (React): Admin / Super Admin or VERIFY_VISIT, for every employee
router.patch("/visits/:id/verification", auth, checkPermission("VERIFY_VISIT"), setVisitVerification);
router.get("/visits/:id/verification-history", auth, PM.checkAnyPermission(["VERIFY_VISIT", "VIEW_VISIT_REPORT"]), getVisitVerificationHistory);

module.exports = router;
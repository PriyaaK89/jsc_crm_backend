const express = require("express");
// Marketing APK features: automatic for department 2, assigned for other departments
const PM = require("../middleware/permission.middleware");
const { APK } = require("../utils/marketingAccess");
const router = express.Router();
const { checkAnyPermission, checkPermission } = require("../middleware/permission.middleware");
const auth = require("../middleware/auth.middleware");
const controller = require("../controllers/empTarget.controller");
const { allowRoles } = require("../middleware/role.middleware");

router.post( "/assign-employee-target", auth, checkPermission("CREATE_TARGET"), controller.createEmployeeTarget);
router.get( "/get-employee-targets", auth, checkPermission("VIEW_TARGET"), controller.getEmployeeTargets);
router.get( "/get-employee-targets-by-id/:id", auth, checkAnyPermission(["VIEW_TARGET", "UPDATE_TARGET"]), controller.getEmployeeTargetById);
router.put( "/update-employee-targets/:id", auth, checkPermission("UPDATE_TARGET"), controller.updateEmployeeTarget);
router.delete( "/delete-employee-targets/:id", auth, checkPermission("DELETE_TARGET"), controller.deleteEmployeeTarget);
router.get("/all-targets", auth, checkPermission("VIEW_TARGET"), controller.getAllTargets);
// NEW (Target Management, Dec 2026): combined assignment + month plan of multi-month targets
router.post("/assign-employee-targets-combined", auth, checkPermission("CREATE_TARGET"), controller.createCombinedTargets);
router.get("/employee-targets/:id/months", auth, checkAnyPermission(["VIEW_TARGET", "UPDATE_TARGET"]), controller.getTargetMonths);
router.put("/employee-targets/:id/months", auth, checkPermission("UPDATE_TARGET"), controller.updateTargetMonths);

router.get("/my-employee-targets", auth, PM.requireFeature(APK.TARGETS, ["VIEW_TARGET"]), controller.getMyTargets);
router.get("/my-employee-targets/:id/months", auth, PM.requireFeature(APK.TARGETS, ["VIEW_TARGET"]), controller.getMyTargetMonths); // NEW
router.get("/team-employee-targets", auth, PM.requireFeature(APK.TARGETS, ["VIEW_TARGET"]), controller.getTeamTargets);
router.get("/my-group-employee-targets", auth, controller.getMyGroupTargets);
router.get("/my-group-summary", auth, controller.getMyGroupSummary);
module.exports = router;
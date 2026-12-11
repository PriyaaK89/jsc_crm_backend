const express = require("express");
const router = express.Router();
const auth = require("../../middleware/auth.middleware");
const controller = require("../../controllers/assign-area-to-emp/collectionArea.controller");
// NEW (Area Assignment permissions): replaces allowRoles("SUPER_ADMIN", "ADMIN") on the three
// Assign Area routes below. Admin / Super Admin pass automatically; others need the
// permission given on Permission Management (module "Area Assignment").
const { checkAnyPermission } = require("../../middleware/permission.middleware");
const { AREA_ROUTE_PERMISSIONS: AREA } = require("../../services/areaAssignment/areaPermissions");

router.get("/collection-area-config", auth, controller.getCollectionAreaConfig);
router.get("/geo/states", auth, controller.getStates);
router.get("/geo/districts", auth, controller.getDistricts);
router.get("/geo/tehsils", auth, controller.getTehsils);
router.get("/geo/villages", auth, controller.getVillages);

router.get("/employee-collection-areas/:employeeId", auth, controller.getEmployeeCollectionAreas);
router.put("/employee-collection-areas/:employeeId", auth, checkAnyPermission(AREA.update), controller.saveEmployeeCollectionAreas);
router.get("/collection-area-employees", auth, checkAnyPermission(AREA.view), controller.getEmployeesByRole);
router.post("/assign-collection-areas", auth, checkAnyPermission(AREA.update), controller.assignCollectionAreas);
module.exports = router;
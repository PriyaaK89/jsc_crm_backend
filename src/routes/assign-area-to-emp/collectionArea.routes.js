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

// NEW (Package T, 22 Dec 2026): Assign Area → Territories (same permissions as Assign Area)
const territory = require("../../controllers/assign-area-to-emp/areaTerritory.controller");
router.get("/area-territories", auth, checkAnyPermission(AREA.view), territory.listTerritories);
router.get("/area-territory-employees", auth, checkAnyPermission(AREA.view), territory.listAssignableEmployees);
router.get("/employee-territories/:employeeId", auth, checkAnyPermission(AREA.view), territory.getEmployeeTerritories);
router.get("/area-territories/:id", auth, checkAnyPermission(AREA.view), territory.getTerritory);
router.post("/area-territories", auth, checkAnyPermission(AREA.update), territory.createTerritory);
// NEW (Package T): Assign Area -> "Territory name" on the selected areas (create / edit)
router.post("/area-territories/save-selection", auth, checkAnyPermission(AREA.update), territory.saveSelection);
router.put("/area-territories/:id", auth, checkAnyPermission(AREA.update), territory.updateTerritory);
router.post("/area-territories/:id/assign", auth, checkAnyPermission(AREA.update), territory.assignTerritory);
router.post("/area-territories/:id/unassign", auth, checkAnyPermission(AREA.update), territory.unassignTerritory);
router.post("/area-territories/:id/status", auth, checkAnyPermission(AREA.update), territory.setTerritoryStatus);
module.exports = router;
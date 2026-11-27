const express = require('express');
// Marketing APK features: automatic for department 2, assigned for other departments
const PM = require("../middleware/permission.middleware");
const { APK } = require("../utils/marketingAccess");
const router = express.Router();
const { checkPermissionOrSelf } = require("../middleware/permission.middleware");
const locationController = require('../controllers/location.controller');
const auth = require('../middleware/auth.middleware');

router.post('/save-location', auth, locationController.saveLocation);
router.get('/get-route', auth, PM.checkPermissionOrTeam(["VIEW_EMPLOYEE_REPORT"], "employeeId"), locationController.getEmployeeRoute);

module.exports = router;
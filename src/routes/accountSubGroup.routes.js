const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth.middleware");
const { checkPermission } = require("../middleware/permission.middleware");
const c = require("../controllers/accountSubGroup.controller");

// reading is open to logged-in users (ledger forms and filters), like /account-group-list;
// changes use the existing account group permissions
router.get("/account-sub-groups", auth, c.listSubGroups);
router.get("/account-sub-groups/:id", auth, c.getSubGroup);
router.post("/account-sub-groups", auth, checkPermission("CREATE_ACCOUNT_GROUP"), c.createSubGroup);
router.put("/account-sub-groups/:id", auth, checkPermission("UPDATE_ACCOUNT_GROUP"), c.updateSubGroup);
router.delete("/account-sub-groups/:id", auth, checkPermission("DELETE_ACCOUNT_GROUP"), c.deleteSubGroup);

module.exports = router;

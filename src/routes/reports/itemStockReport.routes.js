// NEW (stock-ledger) — Item Stock Report (same permission as the Manufacturing Report)
const express = require("express");
const auth = require("../../middleware/auth.middleware");
const { checkPermission } = require("../../middleware/permission.middleware");
const controller = require("../../controllers/reports/itemStockReport.controller");

const router = express.Router();

router.get("/reports/item-stock", auth, checkPermission("VIEW_INVENTORY_REPORT"), controller.getItemStockReport);

module.exports = router;

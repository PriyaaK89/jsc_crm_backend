// NEW (stock-ledger) — GET /reports/item-stock
// query: view=ITEM|GODOWN|BATCH, search, godown_id, stock_group_id, stock_category_id,
//        item_id, from_date, to_date (YYYY-MM-DD), negative_only=1, page, limit (0 = all, for export)
const model = require("../../models/reports/itemStockReport.model");
const { getHiddenGroupIdsForRequest } = require("../../utils/stockVisibility");

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (s) => DATE_RE.test(s) && !Number.isNaN(new Date(`${s}T00:00:00Z`).getTime())
  && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const idOrNull = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

exports.getItemStockReport = async (req, res) => {
  try {
    const q = req.query || {};
    const fromDate = String(q.from_date || "").trim();
    const toDate = String(q.to_date || "").trim();
    if (fromDate && !validDate(fromDate)) return res.status(400).json({ success: false, message: "Invalid from date" });
    if (toDate && !validDate(toDate)) return res.status(400).json({ success: false, message: "Invalid to date" });
    if (fromDate && toDate && fromDate > toDate) {
      return res.status(400).json({ success: false, message: "From date must be on or before the to date" });
    }
    const view = String(q.view || "ITEM").toUpperCase();
    const rawLimit = q.limit === undefined ? 20 : Number(q.limit);
    const limit = rawLimit === 0 ? 0 : Math.min(Math.max(Number.isFinite(rawLimit) ? rawLimit : 20, 1), 200);

    const data = await model.getItemStockReport({
      view: ["ITEM", "GODOWN", "BATCH"].includes(view) ? view : "ITEM",
      search: String(q.search || "").trim().slice(0, 100) || null,
      godownId: idOrNull(q.godown_id),
      stockGroupId: idOrNull(q.stock_group_id),
      stockCategoryId: idOrNull(q.stock_category_id),
      itemId: idOrNull(q.item_id),
      fromDate: fromDate || null,
      toDate: toDate || null,
      negativeOnly: ["1", "true", "yes"].includes(String(q.negative_only || "").toLowerCase()),
      hiddenGroupIds: await getHiddenGroupIdsForRequest(req),
      page: Math.max(parseInt(q.page, 10) || 1, 1),
      limit,
    });
    return res.status(200).json({ success: true, message: "Item stock report fetched successfully", data });
  } catch (error) {
    console.error("getItemStockReport Error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch the item stock report", error: error.message });
  }
};

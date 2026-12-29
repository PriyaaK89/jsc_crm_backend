// NEW (stock-ledger) — one place for "how much stock is there".
//
// Stock is never stored as a balance: every movement is a row in stock_transactions and
//   current stock = SUM(qty_in) - SUM(qty_out)
// for an item, optionally narrowed to a godown and a batch. The sale forms, stock item
// details, the batch API, the stock item list and the Item Stock Report all use these
// functions, so they always show the same figure. Negative results are returned as they are.
//
// Every function takes a connection or the pool (anything with .query), so it can run
// inside the caller's transaction.
const db = require("../../config/db");
const VC = require("../../utils/voucherCancel"); // NEW (Dec 2026): cancelled vouchers' stock does not count

const round4 = (n) => Math.round(Number(n || 0) * 10000) / 10000;

// batch_no: undefined = all batches; null or "" = only rows without a batch; text = that batch
const batchSql = (batchNo, params) => {
  if (batchNo === undefined) return "";
  if (batchNo === null || batchNo === "") return " AND (st.batch_no IS NULL OR st.batch_no = '')";
  params.push(batchNo);
  return " AND st.batch_no = ?";
};

const currentStock = async (conn, { itemId, godownId = null, batchNo = undefined }) => {
  const params = [itemId];
  let sql = `SELECT COALESCE(SUM(st.qty_in), 0) - COALESCE(SUM(st.qty_out), 0) AS qty
             FROM stock_transactions st WHERE st.stock_item_id = ? AND ${VC.activeStock("st")}`;
  if (godownId) {
    sql += " AND st.godown_id = ?";
    params.push(godownId);
  }
  sql += batchSql(batchNo, params);
  const [rows] = await (conn || db).query(sql, params);
  return round4(rows[0] && rows[0].qty);
};

// [{ godown_id, godown_name, qty }] — every godown that has any movement for the item
const stockByGodown = async (conn, itemId) => {
  const [rows] = await (conn || db).query(
    `SELECT st.godown_id, g.godown_name,
            COALESCE(SUM(st.qty_in), 0) - COALESCE(SUM(st.qty_out), 0) AS qty
     FROM stock_transactions st
     LEFT JOIN godowns g ON g.id = st.godown_id
     WHERE st.stock_item_id = ? AND ${VC.activeStock("st")}
     GROUP BY st.godown_id, g.godown_name
     ORDER BY g.godown_name`,
    [itemId],
  );
  return rows.map((r) => ({ godown_id: Number(r.godown_id), godown_name: r.godown_name, qty: round4(r.qty) }));
};

// { total_qty, unit_id, unit, by_godown } for GET /getstockItemByID
const currentStockSummary = async (conn, item) => {
  const byGodown = await stockByGodown(conn, item.id);
  const total = round4(byGodown.reduce((s, g) => s + g.qty, 0));
  return {
    total_qty: total,
    unit_id: item.unit_id || null,
    unit: item.base_unit_name || null,
    is_negative: total < 0,
    by_godown: byGodown,
  };
};

// batches of an item in a godown, as the batch API returns them
//   includeNegative = false: only batches above zero (existing behaviour)
//   includeNegative = true : every batch whose balance is not zero, negatives included
const batchBalances = async (conn, itemId, godownId, { includeNegative = false } = {}) => {
  const [rows] = await (conn || db).query(
    `SELECT st.batch_no,
            MIN(st.transaction_date) AS mfg_date,
            NULL AS expiry_date,
            SUM(st.qty_in - st.qty_out) AS qty,
            AVG(st.rate) AS rate
     FROM stock_transactions st
     WHERE st.stock_item_id = ? AND st.godown_id = ?
       AND st.batch_no IS NOT NULL AND st.batch_no <> ''
       AND ${VC.activeStock("st")}
     GROUP BY st.batch_no
     HAVING ${includeNegative ? "qty <> 0" : "qty > 0"}
     ORDER BY st.batch_no ASC`,
    [itemId, godownId],
  );
  return rows;
};

// Lines that would end below zero. lines: [{ stock_item_id, godown_id, batch_no, qty }]
// Lines for the same item + godown + batch are added up first.
// Returns [{ stock_item_id, item_name, godown_id, godown_name, batch_no,
//            available_qty, required_qty, closing_qty }]
const negativeStockWarnings = async (conn, lines) => {
  const required = new Map();
  for (const l of lines || []) {
    const qty = Number(l.qty);
    if (!(qty > 0)) continue;
    const key = JSON.stringify([String(l.stock_item_id), String(l.godown_id), l.batch_no || null]);
    required.set(key, (required.get(key) || 0) + qty);
  }
  const out = [];
  for (const [key, need] of required) {
    const [itemId, godownId, batchNo] = JSON.parse(key);
    const available = await currentStock(conn, {
      itemId,
      godownId,
      batchNo: batchNo === null ? undefined : batchNo,
    });
    if (available >= need) continue;
    const [[names]] = await (conn || db).query(
      `SELECT (SELECT item_name FROM stock_items WHERE id = ?) AS item_name,
              (SELECT godown_name FROM godowns WHERE id = ?) AS godown_name`,
      [itemId, godownId],
    );
    out.push({
      stock_item_id: Number(itemId),
      item_name: names ? names.item_name : null,
      godown_id: Number(godownId),
      godown_name: names ? names.godown_name : null,
      batch_no: batchNo,
      available_qty: available,
      required_qty: round4(need),
      closing_qty: round4(available - need),
    });
  }
  return out;
};

// Error the sale / demo screens understand (same shape the direct sale already used)
const negativeStockError = (warnings, message = "Stock will go negative. Please confirm.") => {
  const err = new Error(message);
  err.code = "NEGATIVE_STOCK_CONFIRM";
  err.status = 409;
  err.stockWarnings = warnings;
  return err;
};

const isConfirmed = (v) => ["1", "true", "yes"].includes(String(v === undefined || v === null ? "" : v).toLowerCase());

module.exports = {
  round4,
  currentStock,
  stockByGodown,
  currentStockSummary,
  batchBalances,
  negativeStockWarnings,
  negativeStockError,
  isConfirmed,
};

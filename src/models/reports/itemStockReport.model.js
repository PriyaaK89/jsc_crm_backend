// NEW (stock-ledger) — Item Stock Report.
// Uses the same rule as every other stock figure: stock = SUM(qty_in) - SUM(qty_out) from
// stock_transactions (services/stock/stockQuery.js). Nothing is taken from the opening stock
// record directly.
//
//   Without a from-date:  Opening = OPENING movements + opening-stock adjustments
//                         In / Out = every other movement
//   With a from-date:     Opening = balance of all movements before that date
//                         In / Out = movements from that date (to the to-date)
//   Closing = Opening + In - Out           (all in the item's base unit)
//
// view = ITEM (one row per item) | GODOWN (item + godown) | BATCH (item + godown + batch)
const db = require("../../config/db");
const VC = require("../../utils/voucherCancel"); // NEW (Dec 2026)

const VIEWS = {
  ITEM: { cols: "", group: "si.id" },
  GODOWN: { cols: ", st.godown_id, g.godown_name", group: "si.id, st.godown_id, g.godown_name" },
  BATCH: {
    cols: ", st.godown_id, g.godown_name, NULLIF(st.batch_no, '') AS batch_no",
    group: "si.id, st.godown_id, g.godown_name, NULLIF(st.batch_no, '')",
  },
};

const OPENING_ROW = "(st.transaction_type = 'OPENING' OR st.reference_type = 'OPENING_ADJUSTMENT')";

const buildQuery = (f) => {
  const where = ["1 = 1", VC.activeStock("st")]; // CHANGED (Dec 2026): cancelled vouchers' stock does not count
  const params = [];
  if (f.search) {
    where.push("si.item_name LIKE ?");
    params.push(`%${f.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  }
  if (f.godownId) {
    where.push("st.godown_id = ?");
    params.push(f.godownId);
  }
  if (f.stockGroupId) {
    where.push("si.stock_group_id = ?");
    params.push(f.stockGroupId);
  }
  if (f.stockCategoryId) {
    where.push("si.stock_category_id = ?");
    params.push(f.stockCategoryId);
  }
  if (f.itemId) {
    where.push("si.id = ?");
    params.push(f.itemId);
  }
  if (f.hiddenGroupIds && f.hiddenGroupIds.length) {
    where.push("(si.stock_group_id IS NULL OR si.stock_group_id NOT IN (?))");
    params.push(f.hiddenGroupIds);
  }
  if (f.toDate) {
    where.push("st.transaction_date <= ?");
    params.push(f.toDate);
  }

  // opening / in / out expressions
  let openingExpr;
  let inExpr;
  let outExpr;
  const exprParams = [];
  if (f.fromDate) {
    openingExpr = "SUM(CASE WHEN st.transaction_date < ? THEN st.qty_in - st.qty_out ELSE 0 END)";
    inExpr = "SUM(CASE WHEN st.transaction_date >= ? THEN st.qty_in ELSE 0 END)";
    outExpr = "SUM(CASE WHEN st.transaction_date >= ? THEN st.qty_out ELSE 0 END)";
    exprParams.push(f.fromDate, f.fromDate, f.fromDate);
  } else {
    openingExpr = `SUM(CASE WHEN ${OPENING_ROW} THEN st.qty_in - st.qty_out ELSE 0 END)`;
    inExpr = `SUM(CASE WHEN ${OPENING_ROW} THEN 0 ELSE st.qty_in END)`;
    outExpr = `SUM(CASE WHEN ${OPENING_ROW} THEN 0 ELSE st.qty_out END)`;
  }
  const view = VIEWS[f.view] || VIEWS.ITEM;
  const having = f.negativeOnly ? "HAVING closing_qty < 0" : "";

  const sql = `
    SELECT si.id AS stock_item_id, si.item_name,
           sg.name AS stock_group_name, sc.name AS stock_category_name,
           u.symbol AS unit
           ${view.cols},
           ${openingExpr} AS opening_qty,
           ${inExpr} AS in_qty,
           ${outExpr} AS out_qty,
           SUM(st.qty_in - st.qty_out) AS closing_qty
    FROM stock_transactions st
    JOIN stock_items si ON si.id = st.stock_item_id
    LEFT JOIN stock_groups sg ON sg.id = si.stock_group_id
    LEFT JOIN stock_categories sc ON sc.id = si.stock_category_id
    LEFT JOIN units u ON u.id = si.unit_id
    LEFT JOIN godowns g ON g.id = st.godown_id
    WHERE ${where.join(" AND ")}
    GROUP BY ${view.group}, si.item_name, sg.name, sc.name, u.symbol
    ${having}`;
  return { sql, params: [...exprParams, ...params] };
};

const round4 = (n) => Math.round(Number(n || 0) * 10000) / 10000;

const getItemStockReport = async (f) => {
  const { sql, params } = buildQuery(f);
  const view = VIEWS[f.view] ? f.view : "ITEM";
  const order = view === "ITEM" ? "item_name ASC" : view === "GODOWN" ? "item_name ASC, godown_name ASC" : "item_name ASC, godown_name ASC, batch_no ASC";

  const [[summary]] = await db.query(
    `SELECT COUNT(*) AS total_rows,
            COALESCE(SUM(CASE WHEN x.closing_qty < 0 THEN 1 ELSE 0 END), 0) AS negative_rows,
            COALESCE(SUM(x.opening_qty), 0) AS opening_qty,
            COALESCE(SUM(x.in_qty), 0) AS in_qty,
            COALESCE(SUM(x.out_qty), 0) AS out_qty,
            COALESCE(SUM(x.closing_qty), 0) AS closing_qty
     FROM (${sql}) x`,
    params,
  );

  const limit = f.limit;
  const offset = (f.page - 1) * limit;
  const [rows] = await db.query(
    `SELECT * FROM (${sql}) x ORDER BY ${order} ${limit ? "LIMIT ? OFFSET ?" : ""}`,
    limit ? [...params, limit, offset] : params,
  );

  const total = Number(summary.total_rows) || 0;
  return {
    view,
    rows: rows.map((r) => ({
      stock_item_id: Number(r.stock_item_id),
      item_name: r.item_name,
      stock_group_name: r.stock_group_name || null,
      stock_category_name: r.stock_category_name || null,
      godown_id: r.godown_id !== undefined ? Number(r.godown_id) : undefined,
      godown_name: r.godown_name !== undefined ? r.godown_name : undefined,
      batch_no: r.batch_no !== undefined ? r.batch_no || null : undefined,
      unit: r.unit || null,
      opening_qty: round4(r.opening_qty),
      in_qty: round4(r.in_qty),
      out_qty: round4(r.out_qty),
      closing_qty: round4(r.closing_qty),
      is_negative: round4(r.closing_qty) < 0,
    })),
    totals: {
      // quantities of different units are added only as a rough total
      opening_qty: round4(summary.opening_qty),
      in_qty: round4(summary.in_qty),
      out_qty: round4(summary.out_qty),
      closing_qty: round4(summary.closing_qty),
      negative_rows: Number(summary.negative_rows) || 0,
    },
    pagination: {
      page: f.page,
      limit: limit || total,
      total,
      total_pages: limit ? Math.max(Math.ceil(total / limit), 1) : 1,
    },
  };
};

module.exports = { getItemStockReport, buildQuery };

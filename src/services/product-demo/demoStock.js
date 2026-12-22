// NEW (stock-ledger) — Product Demo stock issue and controlled adjustments.
//
//   * Nothing is deducted when a demo is created or submitted.
//   * At Final Approval the approver chooses the godown (and the batch when the item keeps
//     batches). The quantity issued is the total allocated to active customers, in the
//     item's BASE unit. Stock goes out as one DEMO_ISSUE movement (reference DEMO_REQUEST).
//   * New demos always use the base unit (the backend sets it). For older demos whose
//     quantity was entered in another unit, the approver must enter the base-unit quantity;
//     the original quantity and unit stay visible for reference.
//   * After approval, a change of the allocated total posts only the difference:
//       more -> DEMO_ISSUE (out), less -> DEMO_RETURN (in)
//     each recorded in demo_stock_movements (sequence, before / after totals, user, date,
//     reason). The same edit saved again posts nothing (difference is zero).
//   * Older-unit demos: the allocation total cannot be changed freely; the approver uses
//     the "Adjust issued stock" action with a base-unit quantity and a reason.
//   * Product (stock item), godown and batch are fixed once stock is issued.
//   * Short stock never blocks: the approver confirms a negative-stock warning.
//
// CHANGED (Package G — multi-product demos):
//   * Everything above now works PER PRODUCT ROW (demo_request_items). Each product has its
//     own godown, batch (or No Batch), issued quantity and adjustments; each stock movement
//     carries its demo_item_id. The allocated quantity of a product is the sum of the active
//     customers' quantities for that product (demo_customer_item_allocations).
//   * "No Batch" (Package G option C-a): the approver may issue any item, including one that
//     keeps batches, without a batch. The movement is posted with batch_no NULL: it reduces
//     the godown total and shows as the "No batch" line of the batch-wise stock report. The
//     negative-stock check for such a line uses the godown's total stock of the item.
//   * The demo_requests header columns stay filled as before (issued total, first product's
//     godown and batch) so older screens and reports keep working.
//   * The approval body of a single-product demo may still be { godown_id, batch_no, base_qty }.
// Every function runs on the caller's connection, inside its transaction, with the demo row
// already locked (SELECT ... FOR UPDATE), so two requests cannot both post.
const { HttpError } = require("../../models/product-demo/httpError");
const stockQuery = require("../stock/stockQuery");

const REF = "DEMO_REQUEST";
const num = (v) => Math.round(Number(v || 0) * 10000) / 10000;
const norm = (s) => String(s || "").trim().toUpperCase();
const truthy = (v) => ["1", "true", "yes"].includes(String(v === undefined || v === null ? "" : v).toLowerCase());

const ITEM_SELECT = `
    SELECT di.id AS demo_item_id, di.stock_item_id, di.item_name, di.qty, di.unit, di.rate, di.is_free_sample,
           di.stock_godown_id, di.stock_batch_no, di.stock_issued_qty, di.stock_issued_at, di.stock_issued_by,
           si.item_name AS stock_item_name, si.unit_id, si.maintain_in_batches,
           u.symbol AS base_unit
    FROM demo_request_items di
    JOIN stock_items si ON si.id = di.stock_item_id
    LEFT JOIN units u ON u.id = si.unit_id`;

// the demo's FIRST product row + the item's base unit (kept for older callers)
const productOf = async (conn, demoId) => {
  const [[row]] = await conn.query(`${ITEM_SELECT} WHERE di.demo_id = ? ORDER BY di.id LIMIT 1`, [demoId]);
  return row || null;
};

// NEW (Package G): every product row of the demo, oldest first
const itemsOf = async (conn, demoId) => {
  const [rows] = await conn.query(`${ITEM_SELECT} WHERE di.demo_id = ? ORDER BY di.id`, [demoId]);
  return rows;
};

// true when the demo quantity is in the item's base unit (always true for new demos)
const isBaseUnit = (product) => !!product && !!product.base_unit && norm(product.unit) === norm(product.base_unit);

// whole demo, all products (demo_request_customers.allocated_qty = the customer's total)
const allocatedTotal = async (conn, demoId) => {
  const [[r]] = await conn.query(
    `SELECT COALESCE(SUM(allocated_qty), 0) AS total
     FROM demo_request_customers WHERE demo_id = ? AND is_removed = 0`,
    [demoId],
  );
  return num(r.total);
};

// NEW (Package G): Map demo_item_id -> quantity allocated to active customers
// A customer saved by the code before Package G (no rows in demo_customer_item_allocations)
// counts on the first product, the product the older code meant.
const allocatedByItem = async (conn, demoId) => {
  const [rows] = await conn.query(
    `SELECT a.demo_item_id, COALESCE(SUM(a.allocated_qty), 0) AS total
     FROM demo_customer_item_allocations a
     JOIN demo_request_customers c ON c.id = a.demo_customer_id
     WHERE a.demo_id = ? AND c.is_removed = 0
     GROUP BY a.demo_item_id`,
    [demoId],
  );
  const out = new Map(rows.map((r) => [Number(r.demo_item_id), num(r.total)]));
  const [[first]] = await conn.query(`SELECT MIN(id) AS id FROM demo_request_items WHERE demo_id = ?`, [demoId]);
  if (first && first.id) {
    const [[legacy]] = await conn.query(
      `SELECT COALESCE(SUM(c.allocated_qty), 0) AS total
       FROM demo_request_customers c
       WHERE c.demo_id = ? AND c.is_removed = 0
         AND NOT EXISTS (SELECT 1 FROM demo_customer_item_allocations a WHERE a.demo_customer_id = c.id)`,
      [demoId],
    );
    const extra = num(legacy && legacy.total);
    if (extra) out.set(Number(first.id), num((out.get(Number(first.id)) || 0) + extra));
  }
  return out;
};

// Demos issued before the per-product columns existed have the issue only on the header
// (the Package G backfill copied it to the first product; this covers any row it missed).
const withLegacyIssue = (demo, items) => {
  if (!demo.stock_issued_at || !items.length || items.some((i) => i.stock_issued_at)) return items;
  const [first, ...rest] = items;
  return [{
    ...first,
    stock_godown_id: demo.stock_godown_id,
    stock_batch_no: demo.stock_batch_no,
    stock_issued_qty: demo.stock_issued_qty,
    stock_issued_at: demo.stock_issued_at,
    stock_issued_by: demo.stock_issued_by,
    legacy_header_issue: true,
  }, ...rest];
};

const nextSeq = async (conn, demoId) => {
  const [[r]] = await conn.query(`SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM demo_stock_movements WHERE demo_id = ?`, [demoId]);
  return Number(r.s);
};

const postMovement = async (conn, { demo, product, godownId, batchNo, qtyOut, qtyIn, movement, before, after, reason, userId }) => {
  const qty = num(qtyOut || qtyIn);
  const rate = num(product.rate);
  const [st] = await conn.query(
    `INSERT INTO stock_transactions (
       transaction_type, reference_type, reference_id, transaction_date,
       stock_item_id, godown_id, batch_no, unit_id, qty_in, qty_out, rate, amount, remarks, created_by)
     VALUES (?, ?, ?, CURDATE(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      qtyOut ? "DEMO_ISSUE" : "DEMO_RETURN", REF, demo.id,
      product.stock_item_id, godownId, batchNo || null, product.unit_id || null,
      num(qtyIn), num(qtyOut), rate, Math.round(qty * rate * 100) / 100,
      `${demo.demo_no || `Demo ${demo.id}`}: ${reason || movement}`, userId || null,
    ],
  );
  const seq = await nextSeq(conn, demo.id);
  // CHANGED (Package G): the movement records which product row it belongs to
  await conn.query(
    `INSERT INTO demo_stock_movements (
       demo_id, demo_item_id, seq, movement, qty, issued_total_before, issued_total_after,
       stock_item_id, godown_id, batch_no, stock_transaction_id, reason, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      demo.id, product.demo_item_id || null, seq, movement, qty, num(before), num(after),
      product.stock_item_id, godownId, batchNo || null, st.insertId, reason || null, userId || null,
    ],
  );
  return { stock_transaction_id: st.insertId, seq };
};

// lines: [{ product, godownId, batchNo, qty }] — one combined warning list (one confirm)
const checkNegativeLines = async (conn, lines, confirm, message) => {
  const wanted = lines
    .filter((l) => l.qty > 0)
    .map((l) => ({ stock_item_id: l.product.stock_item_id, godown_id: l.godownId, batch_no: l.batchNo || null, qty: l.qty }));
  if (!wanted.length) return;
  const warnings = await stockQuery.negativeStockWarnings(conn, wanted);
  if (warnings.length && !confirm) throw stockQuery.negativeStockError(warnings, message);
};

const checkNegative = (conn, product, godownId, batchNo, qty, confirm) =>
  checkNegativeLines(conn, [{ product, godownId, batchNo, qty }], confirm,
    "Issuing this demo quantity will make stock negative. Please confirm.");

// header = sum of the products; godown / batch of the first product (older screens read these)
const refreshHeader = async (conn, demoId, { setIssuedAt = false, userId = null } = {}) => {
  const items = await itemsOf(conn, demoId);
  const issued = items.filter((i) => i.stock_issued_at);
  if (!issued.length) return;
  const total = num(issued.reduce((s, i) => s + num(i.stock_issued_qty), 0));
  const first = issued[0];
  if (setIssuedAt) {
    await conn.query(
      `UPDATE demo_requests
       SET stock_godown_id = ?, stock_batch_no = ?, stock_issued_qty = ?, stock_issued_at = NOW(), stock_issued_by = ?
       WHERE id = ?`,
      [first.stock_godown_id, first.stock_batch_no || null, total, userId || null, demoId],
    );
  } else {
    await conn.query(`UPDATE demo_requests SET stock_issued_qty = ? WHERE id = ?`, [total, demoId]);
  }
};

// approval body -> one entry per product row
const parseIssueLines = (body, items) => {
  let lines = body.items;
  if (typeof lines === "string") {
    try { lines = JSON.parse(lines); } catch { throw new HttpError(400, "items must be valid JSON"); }
  }
  if (lines === undefined || lines === null) {
    // older single-product body: { godown_id, batch_no, base_qty }
    if (items.length > 1) throw new HttpError(400, "Select the godown (and batch) for each product of this demo");
    return [{
      demo_item_id: items[0].demo_item_id, godown_id: body.godown_id, batch_no: body.batch_no,
      no_batch: body.no_batch, base_qty: body.base_qty,
    }];
  }
  if (!Array.isArray(lines)) throw new HttpError(400, "items must be an array");
  const byId = new Map();
  for (const l of lines) {
    const id = Number(l && l.demo_item_id);
    if (!items.some((i) => Number(i.demo_item_id) === id)) throw new HttpError(400, `Product row ${l && l.demo_item_id} is not part of this demo`);
    if (byId.has(id)) throw new HttpError(400, `Product row ${id} is listed more than once`);
    byId.set(id, l);
  }
  return items.map((i) => {
    const l = byId.get(Number(i.demo_item_id));
    if (!l) throw new HttpError(400, `Select the godown for ${i.item_name || i.stock_item_name}`);
    return l;
  });
};

/**
 * Stock issue at Final Approval.
 * body (Package G): { items: [{ demo_item_id, godown_id, batch_no | null, no_batch?, base_qty? }], confirm_negative_stock }
 * body (older, single-product demos): { godown_id, batch_no, base_qty, confirm_negative_stock }
 *   batch_no empty + no_batch = 1 -> issue without a batch (allowed for every item)
 * Returns { issued_qty, unit, godown_id, godown_name, batch_no, stock_transaction_id | null, items: [...] }
 */
const issueOnApproval = async (conn, demo, body, userId) => {
  // never issue twice (a repeated approval call, or a demo already issued)
  if (demo.stock_issued_at) throw new HttpError(409, "Stock for this demo has already been issued");
  const items = await itemsOf(conn, demo.id);
  if (!items.length) throw new HttpError(400, "This demo has no product");
  const lines = parseIssueLines(body || {}, items);
  const allocated = await allocatedByItem(conn, demo.id);

  const plan = [];
  for (let k = 0; k < items.length; k += 1) {
    const product = items[k];
    const line = lines[k];
    const label = product.item_name || product.stock_item_name;

    const godownId = Number(line.godown_id);
    if (!Number.isInteger(godownId) || godownId <= 0) {
      throw new HttpError(400, `Select the godown the demo stock of ${label} will be issued from`);
    }
    const [[godown]] = await conn.query(`SELECT id, godown_name FROM godowns WHERE id = ?`, [godownId]);
    if (!godown) throw new HttpError(400, `Selected godown for ${label} was not found`);

    const batchNo = line.batch_no === undefined || line.batch_no === null ? "" : String(line.batch_no).trim();
    const noBatch = !batchNo && truthy(line.no_batch);
    if (Number(product.maintain_in_batches) === 1 && !batchNo && !noBatch) {
      throw new HttpError(400, `Select the batch (or "No Batch"): ${label} maintains batches`);
    }

    let qty;
    if (isBaseUnit(product)) {
      qty = allocated.get(Number(product.demo_item_id)) || 0;
    } else {
      // older demo in another unit: the approver states the base-unit quantity
      const raw = line.base_qty;
      qty = num(raw);
      if (raw === undefined || raw === null || raw === "" || !Number.isFinite(Number(raw)) || qty < 0) {
        throw new HttpError(
          400,
          `${label}: the demo quantity is ${num(product.qty)} ${product.unit || "(no unit)"}. ` +
            `Enter the quantity to issue in ${product.base_unit || "the base unit"}.`,
        );
      }
    }
    plan.push({ product, godownId, godownName: godown.godown_name, batchNo, qty: num(qty) });
  }

  await checkNegativeLines(conn, plan, stockQuery.isConfirmed(body && body.confirm_negative_stock),
    "Issuing this demo quantity will make stock negative. Please confirm.");

  const out = [];
  for (const p of plan) {
    let stockTxnId = null;
    if (p.qty > 0) {
      const r = await postMovement(conn, {
        demo, product: p.product, godownId: p.godownId, batchNo: p.batchNo, qtyOut: p.qty, movement: "ISSUE",
        before: 0, after: p.qty, reason: "Issued on final approval", userId,
      });
      stockTxnId = r.stock_transaction_id;
    }
    await conn.query(
      `UPDATE demo_request_items
       SET stock_godown_id = ?, stock_batch_no = ?, stock_issued_qty = ?, stock_issued_at = NOW(), stock_issued_by = ?
       WHERE id = ? AND demo_id = ?`,
      [p.godownId, p.batchNo || null, p.qty, userId || null, p.product.demo_item_id, demo.id],
    );
    out.push({
      demo_item_id: Number(p.product.demo_item_id),
      stock_item_id: Number(p.product.stock_item_id),
      item_name: p.product.item_name || p.product.stock_item_name,
      issued_qty: p.qty,
      unit: p.product.base_unit,
      godown_id: p.godownId,
      godown_name: p.godownName,
      batch_no: p.batchNo || null,
      stock_transaction_id: stockTxnId,
    });
  }
  await refreshHeader(conn, demo.id, { setIssuedAt: true, userId });

  const first = out[0];
  return {
    issued_qty: num(out.reduce((s, o) => s + o.issued_qty, 0)),
    unit: first.unit,
    godown_id: first.godown_id,
    godown_name: first.godown_name,
    batch_no: first.batch_no,
    stock_transaction_id: first.stock_transaction_id,
    items: out,
  };
};

// NEW (Package G): post the difference for ONE product row (base unit). null = nothing to do.
const adjustItem = async (conn, demo, product, newQty, { reason, userId, confirmNegative }) => {
  if (!product.stock_issued_at) return null;
  const before = num(product.stock_issued_qty);
  const after = num(newQty);
  const diff = num(after - before);
  if (diff === 0) return null;

  const godownId = Number(product.stock_godown_id);
  const batchNo = product.stock_batch_no || null;
  if (diff > 0) await checkNegative(conn, product, godownId, batchNo, diff, confirmNegative);

  const r = await postMovement(conn, {
    demo, product, godownId, batchNo,
    qtyOut: diff > 0 ? diff : 0,
    qtyIn: diff < 0 ? -diff : 0,
    movement: diff > 0 ? "ADJUST_OUT" : "ADJUST_IN",
    before, after,
    reason: reason || `Issued quantity changed from ${before} to ${after}`,
    userId,
  });
  // an older issue that lived only on the header is written onto the product row now
  await conn.query(
    `UPDATE demo_request_items
     SET stock_issued_qty = ?, stock_godown_id = ?, stock_batch_no = ?,
         stock_issued_at = COALESCE(stock_issued_at, ?), stock_issued_by = COALESCE(stock_issued_by, ?)
     WHERE id = ? AND demo_id = ?`,
    [after, godownId, batchNo, product.stock_issued_at, product.stock_issued_by || null, product.demo_item_id, demo.id],
  );
  return {
    demo_item_id: Number(product.demo_item_id),
    item_name: product.item_name || product.stock_item_name,
    before, after, difference: diff, unit: product.base_unit, ...r,
  };
};

// Collect the per-product results into the shape the screens already read
const combine = (results) => {
  const done = results.filter(Boolean);
  if (!done.length) return null;
  const before = num(done.reduce((s, r) => s + r.before, 0));
  const after = num(done.reduce((s, r) => s + r.after, 0));
  return {
    before, after, difference: num(after - before), unit: done[0].unit,
    stock_transaction_id: done[0].stock_transaction_id, seq: done[0].seq, items: done,
  };
};

/**
 * Post the difference between the issued quantity and a new quantity.
 *  - adjustIssued(conn, demo, number, opts)           -> single-product demos (older callers)
 *  - adjustIssued(conn, demo, number, { demoItemId }) -> one product row
 * null = nothing to do.
 */
const adjustIssued = async (conn, demo, newQty, { reason, userId, confirmNegative, demoItemId } = {}) => {
  if (!demo.stock_issued_at) return null; // approved before this release, or not approved
  const items = withLegacyIssue(demo, await itemsOf(conn, demo.id));
  const product = demoItemId
    ? items.find((i) => Number(i.demo_item_id) === Number(demoItemId))
    : items[0];
  if (!product) throw new HttpError(400, "Product row not found on this demo");
  const r = await adjustItem(conn, demo, product, newQty, { reason, userId, confirmNegative });
  if (!r) return null;
  await refreshHeader(conn, demo.id);
  return combine([r]);
};

/**
 * NEW (Package G): after an allocation edit of an issued demo, every base-unit product follows
 * its own allocated total (difference only). Older-unit products may not change their total.
 * One combined negative-stock warning for all products. null = nothing posted.
 */
const followAllocations = async (conn, demo, allocatedBefore, { reason, userId, confirmNegative }) => {
  if (!demo.stock_issued_at) return null;
  const items = withLegacyIssue(demo, await itemsOf(conn, demo.id));
  const after = await allocatedByItem(conn, demo.id);

  const work = [];
  for (const p of items) {
    if (!p.stock_issued_at) continue;
    const id = Number(p.demo_item_id);
    const target = num(after.get(id) || 0);
    if (!isBaseUnit(p)) {
      if (num(allocatedBefore.get(id) || 0) !== target) {
        throw new HttpError(400, `${p.item_name || p.stock_item_name}: the quantity of this older demo was entered in ${p.unit || "another unit"}. Change the allocation together with "Adjust issued stock" (quantity in ${p.base_unit || "the base unit"}).`);
      }
      continue;
    }
    if (num(target - num(p.stock_issued_qty)) !== 0) work.push({ p, target });
  }
  if (!work.length) return null;

  await checkNegativeLines(
    conn,
    work.filter((w) => w.target > num(w.p.stock_issued_qty)).map((w) => ({
      product: w.p, godownId: Number(w.p.stock_godown_id), batchNo: w.p.stock_batch_no || null,
      qty: num(w.target - num(w.p.stock_issued_qty)),
    })),
    confirmNegative,
    "Issuing this demo quantity will make stock negative. Please confirm.",
  );

  const results = [];
  for (const w of work) {
    const before = num(w.p.stock_issued_qty);
    results.push(await adjustItem(conn, demo, w.p, w.target, {
      reason: reason || `Allocation changed from ${before} to ${w.target}`,
      userId,
      confirmNegative: true, // already confirmed above for all products together
    }));
  }
  await refreshHeader(conn, demo.id);
  return combine(results);
};

// What is issued + full movement history, for the demo detail screen
const summary = async (conn, demo) => {
  const items = withLegacyIssue(demo, await itemsOf(conn, demo.id));
  const product = items[0] || null;
  const [moves] = await conn.query(
    `SELECT m.seq, m.movement, m.qty, m.issued_total_before, m.issued_total_after, m.batch_no, m.godown_id,
            m.demo_item_id, m.stock_item_id, si.item_name,
            g.godown_name, m.reason, m.stock_transaction_id, m.created_at, u.name AS created_by_name
     FROM demo_stock_movements m
     LEFT JOIN godowns g ON g.id = m.godown_id
     LEFT JOIN stock_items si ON si.id = m.stock_item_id
     LEFT JOIN users u ON u.id = m.created_by
     WHERE m.demo_id = ? ORDER BY m.seq`,
    [demo.id],
  );
  const godownIds = [...new Set([demo.stock_godown_id, ...items.map((i) => i.stock_godown_id)].filter(Boolean))];
  const godownNames = new Map();
  if (godownIds.length) {
    const [gs] = await conn.query(`SELECT id, godown_name FROM godowns WHERE id IN (?)`, [godownIds]);
    for (const g of gs) godownNames.set(Number(g.id), g.godown_name);
  }
  const allocated = await allocatedTotal(conn, demo.id);
  const byItem = await allocatedByItem(conn, demo.id);
  return {
    issued: !!demo.stock_issued_at,
    issued_qty: demo.stock_issued_at ? num(demo.stock_issued_qty) : null,
    godown_id: demo.stock_godown_id || null,
    godown_name: demo.stock_godown_id ? godownNames.get(Number(demo.stock_godown_id)) || null : null,
    batch_no: demo.stock_batch_no || null,
    issued_at: demo.stock_issued_at || null,
    base_unit: product ? product.base_unit : null,
    requested_qty: product ? num(product.qty) : null,
    requested_unit: product ? product.unit : null,
    stock_item_id: product ? Number(product.stock_item_id) : null,
    maintain_in_batches: product ? Number(product.maintain_in_batches) === 1 : false,
    // CHANGED (Package G): true only when every product is in its base unit
    quantity_in_base_unit: items.length > 0 && items.every(isBaseUnit),
    allocated_total: allocated,
    movements: moves,
    // NEW (Package G): one entry per product row
    items: items.map((i) => ({
      demo_item_id: Number(i.demo_item_id),
      stock_item_id: Number(i.stock_item_id),
      item_name: i.item_name || i.stock_item_name,
      requested_qty: num(i.qty),
      requested_unit: i.unit,
      base_unit: i.base_unit,
      maintain_in_batches: Number(i.maintain_in_batches) === 1,
      quantity_in_base_unit: isBaseUnit(i),
      allocated_total: num(byItem.get(Number(i.demo_item_id)) || 0),
      issued: !!i.stock_issued_at,
      issued_qty: i.stock_issued_at ? num(i.stock_issued_qty) : null,
      godown_id: i.stock_godown_id || null,
      godown_name: i.stock_godown_id ? godownNames.get(Number(i.stock_godown_id)) || null : null,
      batch_no: i.stock_batch_no || null,
      issued_at: i.stock_issued_at || null,
    })),
  };
};

// unit for a new / edited demo product: always the item's base unit
const baseUnitSymbol = async (conn, stockItemId) => {
  const [[r]] = await conn.query(
    `SELECT u.symbol FROM stock_items si LEFT JOIN units u ON u.id = si.unit_id WHERE si.id = ?`,
    [stockItemId],
  );
  return r ? r.symbol || null : null;
};

module.exports = {
  REF,
  productOf,
  itemsOf,
  isBaseUnit,
  allocatedTotal,
  allocatedByItem,
  issueOnApproval,
  adjustIssued,
  followAllocations,
  summary,
  baseUnitSymbol,
};

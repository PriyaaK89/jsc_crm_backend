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
// Every function runs on the caller's connection, inside its transaction, with the demo row
// already locked (SELECT ... FOR UPDATE), so two requests cannot both post.
const { HttpError } = require("../../models/product-demo/httpError");
const stockQuery = require("../stock/stockQuery");

const REF = "DEMO_REQUEST";
const num = (v) => Math.round(Number(v || 0) * 10000) / 10000;
const norm = (s) => String(s || "").trim().toUpperCase();

// the demo's product row + the item's base unit
const productOf = async (conn, demoId) => {
  const [[row]] = await conn.query(
    `SELECT di.id AS demo_item_id, di.stock_item_id, di.item_name, di.qty, di.unit, di.rate,
            si.item_name AS stock_item_name, si.unit_id, si.maintain_in_batches,
            u.symbol AS base_unit
     FROM demo_request_items di
     JOIN stock_items si ON si.id = di.stock_item_id
     LEFT JOIN units u ON u.id = si.unit_id
     WHERE di.demo_id = ?
     ORDER BY di.id LIMIT 1`,
    [demoId],
  );
  return row || null;
};

// true when the demo quantity is in the item's base unit (always true for new demos)
const isBaseUnit = (product) => !!product && !!product.base_unit && norm(product.unit) === norm(product.base_unit);

const allocatedTotal = async (conn, demoId) => {
  const [[r]] = await conn.query(
    `SELECT COALESCE(SUM(allocated_qty), 0) AS total
     FROM demo_request_customers WHERE demo_id = ? AND is_removed = 0`,
    [demoId],
  );
  return num(r.total);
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
  await conn.query(
    `INSERT INTO demo_stock_movements (
       demo_id, seq, movement, qty, issued_total_before, issued_total_after,
       stock_item_id, godown_id, batch_no, stock_transaction_id, reason, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [demo.id, seq, movement, qty, num(before), num(after), product.stock_item_id, godownId, batchNo || null, st.insertId, reason || null, userId || null],
  );
  return { stock_transaction_id: st.insertId, seq };
};

const checkNegative = async (conn, product, godownId, batchNo, qty, confirm) => {
  if (!(qty > 0)) return;
  const warnings = await stockQuery.negativeStockWarnings(conn, [
    { stock_item_id: product.stock_item_id, godown_id: godownId, batch_no: batchNo || null, qty },
  ]);
  if (warnings.length && !confirm) {
    throw stockQuery.negativeStockError(warnings, "Issuing this demo quantity will make stock negative. Please confirm.");
  }
};

/**
 * Stock issue at Final Approval. body: { godown_id, batch_no, base_qty, confirm_negative_stock }
 * Returns { issued_qty, unit, godown_id, batch_no, stock_transaction_id | null }
 */
const issueOnApproval = async (conn, demo, body, userId) => {
  // never issue twice (a repeated approval call, or a demo already issued)
  if (demo.stock_issued_at) throw new HttpError(409, "Stock for this demo has already been issued");
  const product = await productOf(conn, demo.id);
  if (!product) throw new HttpError(400, "This demo has no product");

  const godownId = Number(body.godown_id);
  if (!Number.isInteger(godownId) || godownId <= 0) {
    throw new HttpError(400, "Select the godown the demo stock will be issued from");
  }
  const [[godown]] = await conn.query(`SELECT id, godown_name FROM godowns WHERE id = ?`, [godownId]);
  if (!godown) throw new HttpError(400, "Selected godown was not found");

  const batchNo = body.batch_no === undefined || body.batch_no === null ? "" : String(body.batch_no).trim();
  if (Number(product.maintain_in_batches) === 1 && !batchNo) {
    throw new HttpError(400, `Select the batch: ${product.stock_item_name} maintains batches`);
  }

  let qty;
  if (isBaseUnit(product)) {
    qty = await allocatedTotal(conn, demo.id);
  } else {
    // older demo in another unit: the approver states the base-unit quantity
    const raw = body.base_qty;
    qty = num(raw);
    if (raw === undefined || raw === null || raw === "" || !Number.isFinite(Number(raw)) || qty < 0) {
      throw new HttpError(
        400,
        `This demo's quantity is ${num(product.qty)} ${product.unit || "(no unit)"}. ` +
          `Enter the quantity to issue in ${product.base_unit || "the base unit"}.`,
      );
    }
  }

  await checkNegative(conn, product, godownId, batchNo, qty, stockQuery.isConfirmed(body.confirm_negative_stock));

  let stockTxnId = null;
  if (qty > 0) {
    const r = await postMovement(conn, {
      demo, product, godownId, batchNo, qtyOut: qty, movement: "ISSUE", before: 0, after: qty,
      reason: "Issued on final approval", userId,
    });
    stockTxnId = r.stock_transaction_id;
  }
  await conn.query(
    `UPDATE demo_requests
     SET stock_godown_id = ?, stock_batch_no = ?, stock_issued_qty = ?, stock_issued_at = NOW(), stock_issued_by = ?
     WHERE id = ?`,
    [godownId, batchNo || null, qty, userId || null, demo.id],
  );
  return {
    issued_qty: qty,
    unit: product.base_unit,
    godown_id: godownId,
    godown_name: godown.godown_name,
    batch_no: batchNo || null,
    stock_transaction_id: stockTxnId,
  };
};

// Post the difference between the issued quantity and `newQty` (base unit). null = nothing to do.
const adjustIssued = async (conn, demo, newQty, { reason, userId, confirmNegative }) => {
  if (!demo.stock_issued_at) return null; // approved before this release, or not approved
  const product = await productOf(conn, demo.id);
  const before = num(demo.stock_issued_qty);
  const after = num(newQty);
  const diff = num(after - before);
  if (diff === 0) return null;

  const godownId = Number(demo.stock_godown_id);
  const batchNo = demo.stock_batch_no || null;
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
  await conn.query(`UPDATE demo_requests SET stock_issued_qty = ? WHERE id = ?`, [after, demo.id]);
  return { before, after, difference: diff, unit: product.base_unit, ...r };
};

// What is issued + full movement history, for the demo detail screen
const summary = async (conn, demo) => {
  const product = await productOf(conn, demo.id);
  const [moves] = await conn.query(
    `SELECT m.seq, m.movement, m.qty, m.issued_total_before, m.issued_total_after, m.batch_no, m.godown_id,
            g.godown_name, m.reason, m.stock_transaction_id, m.created_at, u.name AS created_by_name
     FROM demo_stock_movements m
     LEFT JOIN godowns g ON g.id = m.godown_id
     LEFT JOIN users u ON u.id = m.created_by
     WHERE m.demo_id = ? ORDER BY m.seq`,
    [demo.id],
  );
  let godownName = null;
  if (demo.stock_godown_id) {
    const [[g]] = await conn.query(`SELECT godown_name FROM godowns WHERE id = ?`, [demo.stock_godown_id]);
    godownName = g ? g.godown_name : null;
  }
  const allocated = await allocatedTotal(conn, demo.id);
  return {
    issued: !!demo.stock_issued_at,
    issued_qty: demo.stock_issued_at ? num(demo.stock_issued_qty) : null,
    godown_id: demo.stock_godown_id || null,
    godown_name: godownName,
    batch_no: demo.stock_batch_no || null,
    issued_at: demo.stock_issued_at || null,
    base_unit: product ? product.base_unit : null,
    requested_qty: product ? num(product.qty) : null,
    requested_unit: product ? product.unit : null,
    stock_item_id: product ? Number(product.stock_item_id) : null,
    maintain_in_batches: product ? Number(product.maintain_in_batches) === 1 : false,
    quantity_in_base_unit: isBaseUnit(product),
    allocated_total: allocated,
    movements: moves,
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
  isBaseUnit,
  allocatedTotal,
  issueOnApproval,
  adjustIssued,
  summary,
  baseUnitSymbol,
};

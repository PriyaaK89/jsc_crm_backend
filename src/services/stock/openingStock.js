// NEW (stock-ledger) — keeps a stock item's opening stock record, its stock movements and
// its batch record in step, without rewriting history.
//
//   * The OPENING movement written when the item was created is never changed or deleted.
//   * A later change of the opening quantity adds an ADJUSTMENT movement for the difference
//     (reference_type 'OPENING_ADJUSTMENT', reference_id = opening record id), dated like the
//     OPENING movement so reports keep treating it as opening stock.
//   * The opening record is updated in place (its id never changes any more).
//   * Godown / batch can change only while no other movement (sale, purchase, transfer,
//     manufacturing, demo ...) uses the old godown + batch. Then the old place is reversed and
//     the new place receives the quantity, both as ADJUSTMENT movements.
//   * Every change is written to stock_opening_history with before / after values and the
//     movement ids it created.
//
// "Opening balance" of a place = OPENING movement + all OPENING_ADJUSTMENT movements there.
const OPENING_ADJ = "OPENING_ADJUSTMENT";

class OpeningStockError extends Error {
  constructor(status, message, code, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

const num = (v) => Math.round(Number(v || 0) * 10000) / 10000;
const sameBatch = (a, b) => (a || null) === (b || null) || (!a && !b);
const cleanBatch = (b) => {
  const s = b === undefined || b === null ? "" : String(b).trim();
  return s === "" ? null : s;
};

// opening balance at one place
const openingBalanceAt = async (conn, itemId, godownId, batchNo) => {
  const params = [itemId, godownId, OPENING_ADJ];
  let batchSql = " AND (batch_no IS NULL OR batch_no = '')";
  if (batchNo) {
    batchSql = " AND batch_no = ?";
    params.push(batchNo);
  }
  const [[r]] = await conn.query(
    `SELECT COALESCE(SUM(qty_in), 0) - COALESCE(SUM(qty_out), 0) AS qty
     FROM stock_transactions
     WHERE stock_item_id = ? AND godown_id = ?
       AND (transaction_type = 'OPENING' OR reference_type = ?)
       ${batchSql}`,
    // param order: item, godown, OPENING_ADJ, [batch]
    params,
  );
  return num(r.qty);
};

// movements other than opening ones at a place: [{ transaction_type, cnt }]
const otherMovementsAt = async (conn, itemId, godownId, batchNo) => {
  const params = [itemId, godownId, OPENING_ADJ];
  let batchSql = " AND (batch_no IS NULL OR batch_no = '')";
  if (batchNo) {
    batchSql = " AND batch_no = ?";
    params.push(batchNo);
  }
  const [rows] = await conn.query(
    `SELECT transaction_type, COUNT(*) AS cnt
     FROM stock_transactions
     WHERE stock_item_id = ? AND godown_id = ?
       AND transaction_type <> 'OPENING'
       AND (reference_type IS NULL OR reference_type <> ?)
       ${batchSql}
     GROUP BY transaction_type`,
    params,
  );
  return rows.map((r) => ({ transaction_type: r.transaction_type, cnt: Number(r.cnt) }));
};

const insertMovement = async (conn, m) => {
  const [r] = await conn.query(
    `INSERT INTO stock_transactions (
       transaction_type, reference_type, reference_id, transaction_date,
       stock_item_id, godown_id, batch_no, unit_id, qty_in, qty_out, rate, amount, remarks, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      m.transaction_type, m.reference_type, m.reference_id, m.transaction_date,
      m.stock_item_id, m.godown_id, m.batch_no || null, m.unit_id || null,
      num(m.qty_in), num(m.qty_out), num(m.rate), Math.round(Number(m.amount || 0) * 100) / 100,
      m.remarks || null, m.created_by || null,
    ],
  );
  return r.insertId;
};

// batch record keeps dates only; quantities always come from the movements
const upsertBatchRecord = async (conn, { itemId, godownId, batchNo, mfgDate, expiryDate, qty, rate, userId }) => {
  if (!batchNo) return;
  await conn.query(
    `INSERT INTO stock_batches (stock_item_id, godown_id, batch_no, mfg_date, expiry_date, qty, rate, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       mfg_date = COALESCE(VALUES(mfg_date), stock_batches.mfg_date),
       expiry_date = COALESCE(VALUES(expiry_date), stock_batches.expiry_date)`,
    [itemId, godownId, batchNo, mfgDate || null, expiryDate || null, num(qty), num(rate), userId || null],
  );
};

const writeHistory = async (conn, h) => {
  await conn.query(
    `INSERT INTO stock_opening_history (
       stock_item_id, opening_id, action,
       old_godown_id, old_batch_no, old_quantity, old_rate,
       new_godown_id, new_batch_no, new_quantity, new_rate,
       qty_difference, stock_transaction_ids, remarks, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      h.stock_item_id, h.opening_id, h.action,
      h.old_godown_id ?? null, h.old_batch_no ?? null, h.old_quantity ?? null, h.old_rate ?? null,
      h.new_godown_id ?? null, h.new_batch_no ?? null, h.new_quantity ?? null, h.new_rate ?? null,
      h.qty_difference ?? 0, (h.stock_transaction_ids || []).join(",") || null,
      h.remarks || null, h.created_by || null,
    ],
  );
};

const describeMovements = (list) =>
  list.map((m) => `${m.cnt} ${String(m.transaction_type).toLowerCase().replace(/_/g, " ")}`).join(", ");

/**
 * Apply the opening stock sent with a stock item update.
 *   item    : { id, unit_id, maintain_in_batches, track_mfg_date, use_expiry_dates }
 *   payload : opening_stock object from the request (or null / undefined)
 * Returns a short summary for the API response.
 */
const applyOpeningOnUpdate = async (conn, item, payload, userId) => {
  // No opening stock in the request: keep what is there (it is no longer deleted).
  if (!payload) return { changed: false, message: "Opening stock not sent; kept unchanged" };

  const godownId = Number(payload.godown_id);
  if (!Number.isInteger(godownId) || godownId <= 0) {
    throw new OpeningStockError(400, "Godown is required for opening stock", "OPENING_GODOWN_REQUIRED");
  }
  const batchNo = cleanBatch(payload.batch_no);
  if (Number(item.maintain_in_batches) === 1 && !batchNo) {
    throw new OpeningStockError(400, "Batch number is required when batch tracking is enabled", "OPENING_BATCH_REQUIRED");
  }
  const qty = num(payload.quantity);
  if (qty < 0) throw new OpeningStockError(400, "Opening quantity cannot be negative", "OPENING_QTY_INVALID");
  const rate = num(payload.rate);
  const batches = Number(item.maintain_in_batches) === 1;
  const mfgDate = batches && Number(item.track_mfg_date) === 1 ? payload.mfg_date || null : null;
  const expiryDate = batches && Number(item.use_expiry_dates) === 1 ? payload.expiry_date || null : null;
  const unitId = payload.per_unit_id || item.unit_id || null;
  const record = {
    godown_id: godownId,
    batch_no: batchNo,
    mfg_date: mfgDate,
    expiry_date: expiryDate,
    quantity: qty,
    rate,
    supercash_price: num(payload.supercash_price),
    per_unit_id: payload.per_unit_id || null,
    amount: Math.round(qty * rate * 100) / 100,
  };

  // current record (latest, as the details API shows it) and the OPENING movement, locked
  const [oldRows] = await conn.query(
    `SELECT * FROM stock_item_opening_stock WHERE stock_item_id = ? ORDER BY id DESC FOR UPDATE`,
    [item.id],
  );
  const old = oldRows[0] || null;
  const [openingRows] = await conn.query(
    `SELECT * FROM stock_transactions WHERE stock_item_id = ? AND transaction_type = 'OPENING'
     ORDER BY id ASC FOR UPDATE`,
    [item.id],
  );
  const openingMove = openingRows[0] || null;
  const txDate = openingMove ? openingMove.transaction_date : payload.transaction_date || new Date();
  const created = [];

  // ---- first opening stock for this item: same as on create ----
  if (!old) {
    const [ins] = await conn.query(
      `INSERT INTO stock_item_opening_stock
         (stock_item_id, godown_id, batch_no, mfg_date, expiry_date, quantity, rate, supercash_price, per_unit_id, amount)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [item.id, godownId, batchNo, mfgDate, expiryDate, qty, rate, record.supercash_price, record.per_unit_id, record.amount],
    );
    const openingId = ins.insertId;
    if (!openingMove) {
      created.push(await insertMovement(conn, {
        transaction_type: "OPENING", reference_type: "stock_item_opening_stock", reference_id: openingId,
        transaction_date: txDate, stock_item_id: item.id, godown_id: godownId, batch_no: batchNo,
        unit_id: unitId, qty_in: qty, qty_out: 0, rate, amount: record.amount, created_by: userId,
      }));
    } else {
      // an OPENING movement exists without a record: bring the place to the new quantity
      created.push(...(await moveOpening(conn, item, openingMove, { godown_id: openingMove.godown_id, batch_no: cleanBatch(openingMove.batch_no) },
        record, openingId, unitId, txDate, userId)));
    }
    if (batches) await upsertBatchRecord(conn, { itemId: item.id, godownId, batchNo, mfgDate, expiryDate, qty, rate, userId });
    await writeHistory(conn, {
      stock_item_id: item.id, opening_id: openingId, action: "CREATE",
      new_godown_id: godownId, new_batch_no: batchNo, new_quantity: qty, new_rate: rate,
      qty_difference: qty, stock_transaction_ids: created, remarks: "Opening stock added on item edit", created_by: userId,
    });
    return { changed: true, opening_id: openingId, stock_transaction_ids: created };
  }

  // ---- existing record ----
  const oldPlace = { godown_id: Number(old.godown_id), batch_no: cleanBatch(old.batch_no) };
  const placeChanged = oldPlace.godown_id !== godownId || !sameBatch(oldPlace.batch_no, batchNo);

  if (placeChanged) {
    const others = await otherMovementsAt(conn, item.id, oldPlace.godown_id, oldPlace.batch_no);
    if (others.length) {
      throw new OpeningStockError(
        409,
        `The opening stock godown/batch cannot be changed: ${describeMovements(others)} already recorded against ` +
          `${oldPlace.batch_no ? `batch ${oldPlace.batch_no}` : "the current godown (no batch)"}. ` +
          "Moving the opening quantity would split those transactions. You can still change the quantity and rate.",
        "OPENING_PLACE_LOCKED",
        { movements: others },
      );
    }
  }

  created.push(...(await moveOpening(conn, item, openingMove, oldPlace, record, old.id, unitId, txDate, userId)));

  await conn.query(
    `UPDATE stock_item_opening_stock
     SET godown_id = ?, batch_no = ?, mfg_date = ?, expiry_date = ?, quantity = ?, rate = ?,
         supercash_price = ?, per_unit_id = ?, amount = ?
     WHERE id = ?`,
    [godownId, batchNo, mfgDate, expiryDate, qty, rate, record.supercash_price, record.per_unit_id, record.amount, old.id],
  );
  if (batches) await upsertBatchRecord(conn, { itemId: item.id, godownId, batchNo, mfgDate, expiryDate, qty, rate, userId });

  const changedFields = placeChanged || num(old.quantity) !== qty || num(old.rate) !== rate
    || num(old.supercash_price) !== record.supercash_price || String(old.per_unit_id || "") !== String(record.per_unit_id || "")
    || String(old.mfg_date || "") !== String(mfgDate || "") || String(old.expiry_date || "") !== String(expiryDate || "");
  if (changedFields || created.length) {
    await writeHistory(conn, {
      stock_item_id: item.id, opening_id: old.id, action: "UPDATE",
      old_godown_id: oldPlace.godown_id, old_batch_no: oldPlace.batch_no, old_quantity: num(old.quantity), old_rate: num(old.rate),
      new_godown_id: godownId, new_batch_no: batchNo, new_quantity: qty, new_rate: rate,
      qty_difference: num(qty - num(old.quantity)), stock_transaction_ids: created,
      remarks: placeChanged ? "Opening godown/batch changed" : "Opening stock updated", created_by: userId,
    });
  }
  return { changed: !!(changedFields || created.length), opening_id: old.id, stock_transaction_ids: created };
};

// Bring the opening balance to `record` (quantity at its godown + batch) with ADJUSTMENT rows.
// Returns the ids of the movements it inserted (none when nothing changes).
async function moveOpening(conn, item, openingMove, oldPlace, record, openingId, unitId, txDate, userId) {
  const created = [];
  const base = {
    transaction_type: "ADJUSTMENT", reference_type: OPENING_ADJ, reference_id: openingId,
    transaction_date: txDate, stock_item_id: item.id, unit_id: unitId, rate: record.rate, created_by: userId,
  };
  const newPlace = { godown_id: record.godown_id, batch_no: record.batch_no };
  const samePlace = oldPlace.godown_id === newPlace.godown_id && sameBatch(oldPlace.batch_no, newPlace.batch_no);

  if (!samePlace) {
    const oldBal = await openingBalanceAt(conn, item.id, oldPlace.godown_id, oldPlace.batch_no);
    if (oldBal !== 0) {
      created.push(await insertMovement(conn, {
        ...base, godown_id: oldPlace.godown_id, batch_no: oldPlace.batch_no,
        qty_in: oldBal < 0 ? -oldBal : 0, qty_out: oldBal > 0 ? oldBal : 0,
        amount: Math.abs(oldBal) * record.rate,
        remarks: `Opening stock moved to ${newPlace.batch_no ? `batch ${newPlace.batch_no}` : "no batch"} in godown ${newPlace.godown_id}: reversed ${oldBal} here`,
      }));
    }
  }
  const newBal = await openingBalanceAt(conn, item.id, newPlace.godown_id, newPlace.batch_no);
  const diff = num(record.quantity - newBal);
  if (diff !== 0) {
    created.push(await insertMovement(conn, {
      ...base, godown_id: newPlace.godown_id, batch_no: newPlace.batch_no,
      qty_in: diff > 0 ? diff : 0, qty_out: diff < 0 ? -diff : 0,
      amount: Math.abs(diff) * record.rate,
      remarks: `Opening stock changed from ${newBal} to ${record.quantity}`,
    }));
  }
  return created;
}

// Movement history of the opening stock of an item (for the stock item screen / audit)
const openingHistory = async (conn, itemId) => {
  const [rows] = await conn.query(
    `SELECT h.*, u.name AS created_by_name
     FROM stock_opening_history h LEFT JOIN users u ON u.id = h.created_by
     WHERE h.stock_item_id = ? ORDER BY h.id DESC`,
    [itemId],
  );
  return rows;
};

module.exports = {
  OPENING_ADJ,
  OpeningStockError,
  openingBalanceAt,
  otherMovementsAt,
  applyOpeningOnUpdate,
  openingHistory,
  upsertBatchRecord,
  writeHistory,
};

// Additional Discount (ADR): use of approved discounts on Sales.
//
// A sales line uses an approved discount when it carries adr_request_item_id. Nothing else
// in the sales payload changes meaning, and an order with no such line is left untouched.
//
// For an ADR line the server (never the app):
//   * checks: request APPROVED / PARTIALLY_APPROVED, line APPROVED / MODIFIED, same party,
//     same product, same unit, not a super-cash sale, inside valid_from..valid_till on the
//     reservation date, enough balance (approved - used - reserved) under a row lock
//   * gross rate = the line's rate (or the gross rate it stored earlier, so a re-check never
//     applies the discount twice); net rate = gross - approved Rs per unit (fixed at approval)
//   * re-prices the whole order itself (it never trusts the client's amounts for an order that
//     uses an additional discount): every line amount = qty x rate (net rate on ADR lines),
//     GST parts round2 per line, subtotal / CGST / SGST / IGST / tax / total from the lines,
//     total also adds the extra ledgers (PLUS) and subtracts them (MINUS) — the same formulas
//     as the React and APK sales screens. Orders without ADR lines are not touched at all.
// Posting then writes sales_items.rate = net rate; GST and ledger entries come from the
// discounted values through the existing executeApprovedSales / createSales code.
// No extra ledger account, no extra ledger entry, stock quantities unchanged.
//
// Life cycle (adr_utilizations):
//   sales order submitted / edited / resubmitted -> RESERVED (old reservations of the order
//   are RELEASED and re-made from the current payload, in the same transaction)
//   returned / rejected -> RELEASED ; Senior approval posts the voucher -> CONSUMED
//   direct sales voucher -> CONSUMED at once
const H = require("../../controllers/business-plan/bpHelpers");
const C = require("./adrCalc");
const K = require("./adrConstants");

const { HttpError } = H;

const parseMaybe = (v) => {
  if (typeof v === "string") {
    try {
      return { value: JSON.parse(v), wasString: true };
    } catch (_) {
      return { value: [], wasString: true };
    }
  }
  return { value: Array.isArray(v) ? v : [], wasString: false };
};

const truthy = (v) => v === true || v === 1 || v === "1" || v === "true";
const hasKey = (o, k) => o && Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined && o[k] !== null && o[k] !== "";

// ---------------------------------------------------------------- lookups
// approved lines with balance a sales line may use (for the pickers in React / APK)
const eligibleLines = async (runner, { partyLedgerId, stockItemId = null, date }) => {
  const where = [
    "i.party_ledger_id = ?",
    "r.status IN ('APPROVED','PARTIALLY_APPROVED')",
    "i.item_status IN ('APPROVED','MODIFIED')",
    "r.valid_from <= ?",
    "r.valid_till >= ?",
    "i.approved_qty > i.used_qty + i.reserved_qty",
  ];
  const params = [partyLedgerId, date, date];
  if (stockItemId) {
    where.push("i.stock_item_id = ?");
    params.push(stockItemId);
  }
  const [rows] = await runner.query(
    `SELECT i.id AS adr_request_item_id, r.id AS request_id, r.request_no, r.valid_from, r.valid_till,
            i.stock_item_id, si.item_name, i.unit_id, u.symbol AS unit_symbol, i.base_rate,
            i.approved_qty, i.used_qty, i.reserved_qty, i.approved_type, i.approved_value, i.approved_per_unit
     FROM adr_request_items i
     JOIN adr_requests r ON r.id = i.request_id
     LEFT JOIN stock_items si ON si.id = i.stock_item_id
     LEFT JOIN units u ON u.id = i.unit_id
     WHERE ${where.join(" AND ")}
     ORDER BY r.valid_till ASC, r.id ASC`,
    params,
  );
  return rows.map((x) => ({
    adr_request_item_id: Number(x.adr_request_item_id),
    request_id: Number(x.request_id),
    request_no: x.request_no,
    valid_from: x.valid_from,
    valid_till: x.valid_till,
    stock_item_id: Number(x.stock_item_id),
    item_name: x.item_name,
    unit_id: x.unit_id === null ? null : Number(x.unit_id),
    unit_symbol: x.unit_symbol,
    price_at_request: C.num(x.base_rate),
    approved_type: x.approved_type,
    approved_value: C.num(x.approved_value),
    discount_per_unit: C.num(x.approved_per_unit),
    approved_qty: C.num(x.approved_qty),
    used_qty: C.num(x.used_qty),
    reserved_qty: C.num(x.reserved_qty),
    balance_qty: C.r3(C.num(x.approved_qty) - C.num(x.used_qty) - C.num(x.reserved_qty)),
  }));
};

const lockItems = async (conn, itemIds) => {
  const ids = [...new Set(itemIds)].sort((a, b) => a - b);
  if (!ids.length) return new Map();
  await conn.query(`SELECT id FROM adr_request_items WHERE id IN (?) ORDER BY id FOR UPDATE`, [ids]);
  const [rows] = await conn.query(
    `SELECT i.id, i.request_id, i.party_ledger_id, i.stock_item_id, i.unit_id, i.item_status,
            i.approved_qty, i.reserved_qty, i.used_qty, i.approved_per_unit, si.item_name,
            r.request_no, r.status AS request_status, r.valid_from, r.valid_till
     FROM adr_request_items i
     JOIN adr_requests r ON r.id = i.request_id
     LEFT JOIN stock_items si ON si.id = i.stock_item_id
     WHERE i.id IN (?)`,
    [ids],
  );
  return new Map(rows.map((r) => [Number(r.id), r]));
};

// live reservations of a sales order
const reservationsOf = async (conn, approvalId) => {
  const [rows] = await conn.query(
    `SELECT id, request_id, request_item_id, order_line_no, qty, order_date
     FROM adr_utilizations WHERE approval_id = ? AND status = 'RESERVED'`,
    [approvalId],
  );
  return rows.map((r) => ({ ...r, id: Number(r.id), request_item_id: Number(r.request_item_id), qty: C.num(r.qty), order_line_no: Number(r.order_line_no) }));
};

const addHistory = async (conn, h) => {
  await conn.query(
    `INSERT INTO adr_history (request_id, request_item_id, event, actor_id, actor_role, remarks, data_json)
     VALUES (?, ?, ?, ?, 'ACCOUNTS', ?, ?)`,
    [h.requestId, h.itemId, h.event, h.actorId || null, h.remarks ? String(h.remarks).slice(0, 1000) : null, h.data ? JSON.stringify(h.data) : null],
  );
};

// ---------------------------------------------------------------- pricing of the payload
// Mutates payload (items + header totals). Returns the plan of ADR lines.
//   opts.orderDate       date the validity is checked on (today, IST) for new uses
//   opts.keptDates       Map(request_item_id -> earlier reservation date of this order)
//   opts.releasedQty     Map(request_item_id -> qty released from this order just before)
const prepare = async (conn, payload, opts = {}) => {
  if (!payload || typeof payload !== "object") return { lines: [], touched: false };
  const parsed = parseMaybe(payload.items);
  const items = parsed.value;
  const adrIdx = [];
  const detachIdx = [];
  items.forEach((it, k) => {
    if (!it || typeof it !== "object") return;
    if (hasKey(it, "adr_request_item_id")) adrIdx.push(k);
    else if (hasKey(it, "adr_gross_rate") || hasKey(it, "adr_discount_per_unit")) detachIdx.push(k);
  });
  if (!adrIdx.length && !detachIdx.length) return { lines: [], touched: false };

  if (adrIdx.length && truthy(payload.is_supercash_sale)) {
    throw new HttpError(400, "Additional discount cannot be used on a super-cash sale. Remove it from the lines or turn off super-cash.");
  }
  const orderDate = opts.orderDate || H.todayIST();
  const kept = opts.keptDates || new Map();
  const partyId = Number(payload.customer_ledger_id);

  const itemIds = adrIdx.map((k) => H.toId(items[k].adr_request_item_id, `Line ${k + 1}: additional discount`));
  const locked = await lockItems(conn, itemIds);

  // net rate per ADR line, decided below; every line is then re-priced by the server
  const netRate = new Map(); // payload index -> net rate
  // a line whose ADR was removed goes back to its gross rate
  for (const k of detachIdx) {
    const it = items[k];
    const gross = hasKey(it, "adr_gross_rate") && C.r2(it.rate) === C.r2(it.adr_net_rate) ? C.num(it.adr_gross_rate) : C.num(it.rate);
    it.rate = C.r2(gross);
    delete it.adr_gross_rate;
    delete it.adr_discount_per_unit;
    delete it.adr_net_rate;
    delete it.adr_request_no;
    delete it.adr_discount_amount;
  }

  const need = new Map(); // item id -> qty this payload uses
  const lines = [];
  for (const [n, k] of adrIdx.entries()) {
    const it = items[k];
    const lineLabel = `Line ${k + 1}`;
    const row = locked.get(itemIds[n]);
    if (!row) throw new HttpError(400, `${lineLabel}: additional discount not found`);
    const keptDate = kept.get(Number(row.id));
    const checkDate = keptDate || orderDate;
    const reqNo = row.request_no;
    const honoured = keptDate && row.request_status === "EXPIRED";
    if (!K.ACTIVE.includes(row.request_status) && !honoured) {
      throw new HttpError(400, `${lineLabel}: ${reqNo} is ${String(row.request_status).toLowerCase().replace(/_/g, " ")}, it cannot be used`);
    }
    if (!K.USABLE_ITEM.includes(row.item_status)) throw new HttpError(400, `${lineLabel}: this product line of ${reqNo} was not approved`);
    if (Number(row.party_ledger_id) !== partyId) throw new HttpError(400, `${lineLabel}: ${reqNo} was approved for another party`);
    if (Number(row.stock_item_id) !== Number(it.stock_item_id)) throw new HttpError(400, `${lineLabel}: ${reqNo} is for ${row.item_name}, not for this product`);
    if (row.unit_id && hasKey(it, "unit_id") && Number(it.unit_id) !== Number(row.unit_id)) {
      throw new HttpError(400, `${lineLabel}: the line unit differs from the unit of the approved price on ${reqNo}`);
    }
    if (!(row.valid_from <= checkDate && checkDate <= row.valid_till)) {
      throw new HttpError(400, `${lineLabel}: ${reqNo} is valid ${row.valid_from} to ${row.valid_till}; it cannot be used on ${checkDate}`);
    }
    const qty = C.r3(it.billed_qty);
    if (!(qty > 0)) throw new HttpError(400, `${lineLabel}: quantity must be greater than 0`);
    need.set(Number(row.id), C.r3((need.get(Number(row.id)) || 0) + qty));

    const perUnit = C.num(row.approved_per_unit);
    const gross =
      hasKey(it, "adr_gross_rate") && C.r2(it.rate) === C.r2(it.adr_net_rate) && Number(it.adr_request_item_id) === Number(row.id)
        ? C.num(it.adr_gross_rate)
        : C.num(it.rate);
    const net = C.r2(gross - perUnit);
    if (!(net > 0)) throw new HttpError(400, `${lineLabel}: the rate ₹${C.r2(gross).toFixed(2)} is not above the approved discount ₹${perUnit.toFixed(2)} per unit`);
    netRate.set(k, net);
    it.adr_request_item_id = Number(row.id);
    it.adr_request_no = reqNo;
    it.adr_gross_rate = C.r2(gross);
    it.adr_discount_per_unit = C.r2(perUnit);
    it.adr_net_rate = net;
    it.adr_discount_amount = C.r2(qty * perUnit);
    const gstPct = C.num(it.igst_percent) + C.num(it.cgst_percent) + C.num(it.sgst_percent);
    lines.push({
      lineNo: k,
      itemId: Number(row.id),
      requestId: Number(row.request_id),
      requestNo: reqNo,
      itemName: row.item_name,
      qty,
      unitId: row.unit_id === null ? null : Number(row.unit_id),
      gross: C.r2(gross),
      perUnit: C.r2(perUnit),
      net,
      discountAmount: C.r2(qty * perUnit),
      gstPct: C.r2(gstPct),
      gstOnDiscount: C.r2((qty * perUnit * gstPct) / 100),
      orderDate: checkDate,
    });
  }

  // balance under the lock (this order's own reservations were released just before)
  for (const [id, q] of need.entries()) {
    const row = locked.get(id);
    const free = C.r3(C.num(row.approved_qty) - C.num(row.used_qty) - C.num(row.reserved_qty));
    if (q > free + 1e-9) {
      throw new HttpError(400, `${row.item_name}: only ${C.fmtQty(Math.max(0, free))} left on ${row.request_no} (this order needs ${C.fmtQty(q)})`);
    }
  }

  // Server pricing of the whole order (only orders that use an additional discount get here).
  // Same formulas as the React / APK sales screens: amount = qty x rate, each GST part round2,
  // subtotal = sum of amounts, total = sum of line totals + extra ledgers (PLUS adds, MINUS
  // subtracts). Super-cash orders never get here, so every line is billed at its rate.
  let subtotal = 0;
  let igst = 0;
  let cgst = 0;
  let sgst = 0;
  let linesTotal = 0;
  items.forEach((it, k) => {
    if (!it || typeof it !== "object") return;
    const rate = netRate.has(k) ? netRate.get(k) : C.num(it.rate);
    const line = C.salesLineAt({ qty: it.billed_qty, rate, igst: it.igst_percent, cgst: it.cgst_percent, sgst: it.sgst_percent });
    it.rate = C.r2(rate);
    it.amount = line.amount;
    it.igst_amount = line.igst_amount;
    it.cgst_amount = line.cgst_amount;
    it.sgst_amount = line.sgst_amount;
    it.total_amount = line.total_amount;
    subtotal += line.amount;
    igst += line.igst_amount;
    cgst += line.cgst_amount;
    sgst += line.sgst_amount;
    linesTotal += line.total_amount;
  });
  const extras = parseMaybe(payload.extra_ledgers).value;
  const extraTotal = extras.reduce((s2, e) => {
    if (!e || e.ledger_id === "" || e.ledger_id === null || e.ledger_id === undefined) return s2;
    const amt = C.num(e.amount);
    return s2 + (String(e.operation || "PLUS").toUpperCase() === "MINUS" ? -Math.abs(amt) : amt);
  }, 0);
  payload.subtotal = C.r2(subtotal);
  payload.igst_total = C.r2(igst);
  payload.cgst_total = C.r2(cgst);
  payload.sgst_total = C.r2(sgst);
  payload.tax_total = C.r2(igst + cgst + sgst);
  payload.total_amount = C.r2(linesTotal + extraTotal);
  if (payload.tax_mode === undefined || payload.tax_mode === null || payload.tax_mode === "") {
    payload.tax_mode = igst > 0 ? "IGST" : "CGST_SGST";
  }
  payload.items = parsed.wasString ? JSON.stringify(items) : items;
  payload.adr_discount_total = C.r2(lines.reduce((s, l) => s + l.discountAmount, 0));
  if (!lines.length) delete payload.adr_discount_total;
  return { lines, touched: true };
};

// ---------------------------------------------------------------- reservations
const bumpItem = async (conn, itemId, { reserved = 0, used = 0, usedAmount = 0 }) => {
  await conn.query(
    `UPDATE adr_request_items
     SET reserved_qty = reserved_qty + ?, used_qty = used_qty + ?, used_amount = used_amount + ?
     WHERE id = ?`,
    [C.r3(reserved), C.r3(used), C.r2(usedAmount), itemId],
  );
};

const reserve = async (conn, approvalId, plan, userId) => {
  for (const l of plan.lines) {
    await conn.query(
      `INSERT INTO adr_utilizations
         (request_id, request_item_id, source, approval_id, order_line_no, status, live_key, qty, unit_id,
          gross_rate, discount_per_unit, discount_amount, net_rate, gst_percent, gst_on_discount, order_date, created_by)
       VALUES (?, ?, 'SALES_ORDER', ?, ?, 'RESERVED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [l.requestId, l.itemId, approvalId, l.lineNo, `A${approvalId}-L${l.lineNo}`, l.qty, l.unitId, l.gross, l.perUnit, l.discountAmount, l.net, l.gstPct, l.gstOnDiscount, l.orderDate, userId],
    );
    await bumpItem(conn, l.itemId, { reserved: l.qty });
    await addHistory(conn, {
      requestId: l.requestId,
      itemId: l.itemId,
      event: "RESERVED",
      actorId: userId,
      remarks: `Sales order #${approvalId}: ${C.fmtQty(l.qty)} reserved at ₹${l.perUnit.toFixed(2)}/unit`,
      data: { approval_id: approvalId, line: l.lineNo, qty: l.qty, gross_rate: l.gross, net_rate: l.net },
    });
  }
};

// returns Map(request_item_id -> earliest order_date of the released rows)
const releaseOrder = async (conn, approvalId, { userId, reason }) => {
  const rows = await reservationsOf(conn, approvalId);
  const dates = new Map();
  if (!rows.length) return dates;
  const itemIds = rows.map((r) => r.request_item_id);
  await lockItems(conn, itemIds);
  for (const r of rows) {
    await conn.query(
      `UPDATE adr_utilizations SET status = 'RELEASED', live_key = NULL, released_by = ?, released_at = NOW(), release_reason = ?
       WHERE id = ? AND status = 'RESERVED'`,
      [userId || null, reason ? String(reason).slice(0, 500) : null, r.id],
    );
    await bumpItem(conn, r.request_item_id, { reserved: -r.qty });
    const d = r.order_date ? String(r.order_date).slice(0, 10) : null;
    if (d && (!dates.has(r.request_item_id) || d < dates.get(r.request_item_id))) dates.set(r.request_item_id, d);
  }
  const byRequest = new Map();
  for (const r of rows) byRequest.set(Number(r.request_id), [...(byRequest.get(Number(r.request_id)) || []), r]);
  for (const [requestId, list] of byRequest.entries()) {
    await addHistory(conn, {
      requestId,
      itemId: list.length === 1 ? list[0].request_item_id : null,
      event: "RELEASED",
      actorId: userId,
      remarks: `Sales order #${approvalId}: ${reason || "reservation released"}`,
      data: { approval_id: approvalId, lines: list.map((x) => ({ item: x.request_item_id, qty: x.qty })) },
    });
  }
  return dates;
};

const lockOrder = async (conn, approvalId) => {
  await conn.query(`SELECT id FROM transaction_approvals WHERE id = ? FOR UPDATE`, [approvalId]);
};

// Sales order submitted / edited at Junior or Dispatcher / resubmitted / about to be posted:
// release this order's reservations and make them again from the current payload.
// A reservation made while the approval was valid keeps its date (so it is honoured even if
// the approval expires before the order is posted).
const syncOrder = async (conn, approvalId, payload, { userId }) => {
  const parsed = parseMaybe(payload && payload.items);
  const anyAdr = parsed.value.some((it) => it && (hasKey(it, "adr_request_item_id") || hasKey(it, "adr_gross_rate")));
  const existing = await reservationsOf(conn, approvalId);
  if (!anyAdr && !existing.length) return { lines: [], touched: false };
  await lockOrder(conn, approvalId);
  const kept = await releaseOrder(conn, approvalId, { userId, reason: "re-checked after the order changed" });
  const plan = await prepare(conn, payload, { keptDates: kept });
  await reserve(conn, approvalId, plan, userId);
  return plan;
};

// Senior approval posted the voucher. sale: { saleId, voucher_no, salesItemIds: [] (payload order) }
const consumeOrder = async (conn, approvalId, sale, userId) => {
  const rows = await reservationsOf(conn, approvalId);
  if (!rows.length) return 0;
  await lockItems(conn, rows.map((r) => r.request_item_id));
  const perRequest = new Map();
  for (const r of rows) {
    const salesItemId = sale.salesItemIds ? sale.salesItemIds[r.order_line_no] : null;
    if (!salesItemId) throw new Error(`Additional discount: posted sales line ${r.order_line_no + 1} not found`);
    const [[u]] = await conn.query(`SELECT discount_amount FROM adr_utilizations WHERE id = ?`, [r.id]);
    const amount = C.num(u.discount_amount);
    const [res] = await conn.query(
      `UPDATE adr_utilizations
       SET status = 'CONSUMED', live_key = ?, sale_id = ?, sales_item_id = ?, voucher_no = ?, consumed_at = NOW()
       WHERE id = ? AND status = 'RESERVED'`,
      [`S${salesItemId}`, sale.saleId, salesItemId, sale.voucher_no || null, r.id],
    );
    if (!res.affectedRows) throw new Error("Additional discount: reservation changed while posting; please retry");
    await bumpItem(conn, r.request_item_id, { reserved: -r.qty, used: r.qty, usedAmount: amount });
    perRequest.set(Number(r.request_id), C.r2((perRequest.get(Number(r.request_id)) || 0) + amount));
    await addHistory(conn, {
      requestId: r.request_id,
      itemId: r.request_item_id,
      event: "UTILIZED",
      actorId: userId,
      remarks: `Sales voucher ${sale.voucher_no || sale.saleId}: ${C.fmtQty(r.qty)} used, discount ${C.fmtMoney(amount)}`,
      data: { sale_id: sale.saleId, sales_item_id: salesItemId, voucher_no: sale.voucher_no || null, qty: r.qty, discount_amount: amount, approval_id: approvalId },
    });
  }
  for (const [requestId, amount] of perRequest.entries()) {
    await conn.query(`UPDATE adr_requests SET utilized_discount_value = utilized_discount_value + ? WHERE id = ?`, [amount, requestId]);
  }
  return rows.length;
};

// Direct sales voucher: prepared + posted in one transaction. sale: { saleId, voucher_no, salesItemIds }
const consumeDirect = async (conn, plan, sale, userId) => {
  const perRequest = new Map();
  for (const l of plan.lines) {
    const salesItemId = sale.salesItemIds[l.lineNo];
    if (!salesItemId) throw new Error(`Additional discount: posted sales line ${l.lineNo + 1} not found`);
    await conn.query(
      `INSERT INTO adr_utilizations
         (request_id, request_item_id, source, sale_id, sales_item_id, voucher_no, status, live_key, qty, unit_id,
          gross_rate, discount_per_unit, discount_amount, net_rate, gst_percent, gst_on_discount, order_date, created_by, consumed_at)
       VALUES (?, ?, 'DIRECT_SALE', ?, ?, ?, 'CONSUMED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [l.requestId, l.itemId, sale.saleId, salesItemId, sale.voucher_no || null, `S${salesItemId}`, l.qty, l.unitId, l.gross, l.perUnit, l.discountAmount, l.net, l.gstPct, l.gstOnDiscount, l.orderDate, userId],
    );
    await bumpItem(conn, l.itemId, { used: l.qty, usedAmount: l.discountAmount });
    perRequest.set(l.requestId, C.r2((perRequest.get(l.requestId) || 0) + l.discountAmount));
    await addHistory(conn, {
      requestId: l.requestId,
      itemId: l.itemId,
      event: "UTILIZED",
      actorId: userId,
      remarks: `Sales voucher ${sale.voucher_no || sale.saleId}: ${C.fmtQty(l.qty)} used, discount ${C.fmtMoney(l.discountAmount)}`,
      data: { sale_id: sale.saleId, sales_item_id: salesItemId, voucher_no: sale.voucher_no || null, qty: l.qty, discount_amount: l.discountAmount },
    });
  }
  for (const [requestId, amount] of perRequest.entries()) {
    await conn.query(`UPDATE adr_requests SET utilized_discount_value = utilized_discount_value + ? WHERE id = ?`, [amount, requestId]);
  }
};

module.exports = { eligibleLines, prepare, reserve, releaseOrder, syncOrder, consumeOrder, consumeDirect, reservationsOf, lockOrder };

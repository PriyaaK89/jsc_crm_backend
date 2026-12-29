// services/voucher/voucherCancel.service.js — NEW (Dec 2026): Tally-like voucher cancellation.
//
// A cancelled voucher is NEVER deleted. Its own row (sales, receipts, ...) stays as it is, with
// status CANCELLED where the table has a status; its ledger entries stay but are flagged
// is_cancelled = 1 (so balances, reports and calculations leave them out); its stock entries stop
// counting (utils/voucherCancel.activeStock); and one history row is written to
// voucher_cancellations (who, when, why, and what was reversed).
//
// Everything happens in ONE database transaction, with the voucher's ledger rows locked, so a
// voucher can be cancelled only once (no duplicate reversal), and nothing is half done.
//
// Linked vouchers (decision 28 Dec 2026): a bill that still has receipts, payments, credit / debit
// notes, journals or ABS advances adjusted against it is NOT cancelled; the answer lists them so
// they are cancelled first. Cancelling a receipt / payment / note / journal gives its amount back
// to the bills it was adjusted against (pending amount restored, never above the bill amount).
const VC = require("../../utils/voucherCancel");

class VoucherCancelError extends Error {
  constructor(status, message, code, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

// voucher tables (columns as used by the Party Transaction Report)
const CONFIG = {
  SALES: { label: "Sales", table: "sales", date: "sales_date", amount: "total_amount", party: "customer_ledger_id", hasStatus: true },
  PURCHASE: { label: "Purchase", table: "purchases", date: "purchase_date", amount: "total_amount", party: "supplier_ledger_id", hasStatus: true },
  RECEIPT: { label: "Receipt", table: "receipts", date: "receipt_date", amount: "total_amount", party: null, hasStatus: false },
  PAYMENT: { label: "Payment", table: "payments", date: "payment_date", amount: "total_amount", party: null, hasStatus: false },
  JOURNAL: { label: "Journal", table: "journal_master", date: "journal_date", amount: "total_debit", party: null, hasStatus: true },
  CONTRA: { label: "Contra", table: "contra_master", date: "contra_date", amount: "total_amount", party: null, hasStatus: true },
  CREDIT_NOTE: { label: "Credit Note", table: "credit_notes", date: "credit_note_date", amount: "total_amount", party: "customer_ledger_id", hasStatus: true },
  DEBIT_NOTE: { label: "Debit Note", table: "debit_notes", date: "debit_note_date", amount: "total_amount", party: "supplier_ledger_id", hasStatus: true },
};
const TYPES = Object.keys(CONFIG);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const day = (v) => (v ? (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10) : null);
const NO_TABLE = (e) => e && (e.code === "ER_NO_SUCH_TABLE" || /no such table/i.test(e.message || ""));
const BAD_FIELD = (e) => e && (e.code === "ER_BAD_FIELD_ERROR" || /no such column/i.test(e.message || ""));

// a query on a table that may not exist in every database (ABS, ADR): missing -> []
const maybe = async (conn, sql, params) => {
  try {
    const [rows] = await conn.query(sql, params);
    return rows;
  } catch (e) {
    if (NO_TABLE(e) || BAD_FIELD(e)) return [];
    throw e;
  }
};

// can <table>.status hold 'CANCELLED'? (enum without it -> no; varchar -> yes). Cached per table.
const statusCache = new Map();
const statusAllowsCancelled = async (conn, table) => {
  if (statusCache.has(table)) return statusCache.get(table);
  let ok = true;
  try {
    const [rows] = await conn.query(
      `SELECT COLUMN_TYPE AS t FROM information_schema.columns
        WHERE table_schema = DATABASE() AND table_name = ? AND column_name = 'status' LIMIT 1`,
      [table]
    );
    const t = rows[0] ? String(rows[0].t || "") : "";
    ok = !/^enum\(/i.test(t) || /'CANCELLED'/i.test(t);
  } catch (_) {
    ok = true; // no information_schema (test database): try it
  }
  statusCache.set(table, ok);
  return ok;
};

const hasLogTable = async (conn) => {
  try {
    await conn.query("SELECT id FROM voucher_cancellations WHERE 1 = 0");
    return true;
  } catch (e) {
    if (NO_TABLE(e)) return false;
    throw e;
  }
};

const checkType = (type) => {
  const t = String(type || "").toUpperCase().replace(/[\s-]+/g, "_");
  const norm = t === "SALE" ? "SALES" : t === "CREDITNOTE" ? "CREDIT_NOTE" : t === "DEBITNOTE" ? "DEBIT_NOTE" : t;
  if (!CONFIG[norm]) throw new VoucherCancelError(400, `Unknown voucher type ${type}`, "BAD_TYPE");
  return norm;
};

// ------------------------------------------------------------------ bills
// Give an adjusted amount back to a bill: pending = min(bill amount, pending + amount).
// (status is computed first: MySQL evaluates SET from left to right)
const restoreBill = async (conn, table, id, amount) => {
  const amt = r2(amount);
  if (!(amt > 0)) return 0;
  const done = table === "sales_bill_references" ? "RECEIVED" : "PAID";
  const [res] = await conn.query(
    `UPDATE ${table}
        SET status = CASE WHEN LEAST(bill_amount, pending_amount + ?) <= 0 THEN '${done}'
                          WHEN LEAST(bill_amount, pending_amount + ?) >= bill_amount THEN 'PENDING'
                          ELSE 'PARTIAL' END,
            pending_amount = LEAST(bill_amount, pending_amount + ?)
      WHERE id = ?`,
    [amt, amt, amt, id]
  );
  return res.affectedRows || 0;
};

const billSnapshot = async (conn, table, ids) => {
  if (!ids.length) return [];
  const [rows] = await conn.query(
    `SELECT id, reference_no, bill_amount, pending_amount, status FROM ${table} WHERE id IN (?) FOR UPDATE`,
    [ids]
  );
  return rows.map((r) => ({ id: Number(r.id), reference_no: r.reference_no, bill_amount: r2(r.bill_amount), pending_amount: r2(r.pending_amount), status: r.status }));
};

// the bill rows a Sales / Purchase voucher created
const ownBills = async (conn, type, id) => {
  const table = type === "SALES" ? "sales_bill_references" : "purchase_bill_references";
  const key = type === "SALES" ? "sale_id" : "purchase_id";
  const [rows] = await conn.query(
    `SELECT id, reference_no, ledger_id, bill_amount, pending_amount, status FROM ${table} WHERE ${key} = ? FOR UPDATE`,
    [id]
  );
  return { table, rows };
};

// ------------------------------------------------------------------ linked vouchers (block)
const linkedToBills = async (conn, type, voucher, bills) => {
  const out = [];
  const ids = bills.rows.map((b) => Number(b.id));
  const refNos = [...new Set(bills.rows.map((b) => b.reference_no).filter(Boolean))];
  const add = (rows, kind) => rows.forEach((r) => out.push({ type: kind, voucher_no: r.voucher_no || `#${r.id}`, id: Number(r.id), amount: r2(r.amount) }));

  if (type === "SALES") {
    if (ids.length) {
      add(await maybe(conn,
        `SELECT r.id, r.voucher_no, SUM(rbr.reference_amount) AS amount
           FROM receipt_bill_references rbr INNER JOIN receipts r ON r.id = rbr.receipt_id
          WHERE rbr.sales_bill_reference_id IN (?) AND rbr.reference_type = 'AGST REF' AND ${VC.active("RECEIPT", "r.id")}
          GROUP BY r.id, r.voucher_no`, [ids]), "RECEIPT");
      add(await maybe(conn,
        `SELECT cn.id, cn.voucher_no, SUM(cnbr.amount) AS amount
           FROM credit_note_bill_references cnbr INNER JOIN credit_notes cn ON cn.id = cnbr.credit_note_id
          WHERE cnbr.sales_bill_reference_id IN (?) AND cn.status <> 'CANCELLED' AND ${VC.active("CREDIT_NOTE", "cn.id")}
          GROUP BY cn.id, cn.voucher_no`, [ids]), "CREDIT_NOTE");
    }
    // a credit note made on this invoice (return), even without a bill adjustment
    const cnOrig = await maybe(conn,
      `SELECT cn.id, cn.voucher_no, cn.total_amount AS amount FROM credit_notes cn
        WHERE cn.original_sale_id = ? AND cn.status <> 'CANCELLED' AND ${VC.active("CREDIT_NOTE", "cn.id")}`, [voucher.id]);
    cnOrig.filter((r) => !out.some((o) => o.type === "CREDIT_NOTE" && o.id === Number(r.id))).forEach((r) => add([r], "CREDIT_NOTE"));
    add(await maybe(conn,
      `SELECT b.id, b.booking_no AS voucher_no, SUM(a.amount) AS amount
         FROM abs_advance_adjustments a INNER JOIN abs_bookings b ON b.id = a.booking_id
        WHERE a.sale_id = ? GROUP BY b.id, b.booking_no`, [voucher.id]), "ABS_ADVANCE");
  } else {
    if (ids.length) {
      add(await maybe(conn,
        `SELECT p.id, p.voucher_no, SUM(pbr.reference_amount) AS amount
           FROM payment_bill_references pbr INNER JOIN payments p ON p.id = pbr.payment_id
          WHERE pbr.purchase_bill_reference_id IN (?) AND pbr.reference_type = 'AGST REF' AND ${VC.active("PAYMENT", "p.id")}
          GROUP BY p.id, p.voucher_no`, [ids]), "PAYMENT");
      add(await maybe(conn,
        `SELECT dn.id, dn.voucher_no, SUM(dnbr.amount) AS amount
           FROM debit_note_bill_references dnbr INNER JOIN debit_notes dn ON dn.id = dnbr.debit_note_id
          WHERE dnbr.purchase_bill_reference_id IN (?) AND dn.status <> 'CANCELLED' AND ${VC.active("DEBIT_NOTE", "dn.id")}
          GROUP BY dn.id, dn.voucher_no`, [ids]), "DEBIT_NOTE");
    }
  }
  // journals adjusted against these bill numbers of the same party ledger
  if (refNos.length) {
    const ledgerIds = [...new Set(bills.rows.map((b) => Number(b.ledger_id)).filter((n) => n > 0))];
    if (ledgerIds.length) {
      add(await maybe(conn,
        `SELECT jm.id, jm.voucher_no, SUM(jbr.amount) AS amount
           FROM journal_bill_references jbr
           INNER JOIN journal_entries je ON je.id = jbr.journal_entry_id
           INNER JOIN journal_master jm ON jm.id = je.journal_id
          WHERE jbr.reference_type = 'AGST REF' AND jbr.reference_no IN (?) AND jbr.ledger_id IN (?)
            AND ${VC.active("JOURNAL", "jm.id")}
          GROUP BY jm.id, jm.voucher_no`, [refNos, ledgerIds]), "JOURNAL");
    }
  }
  // anything else that lowered the bill (not one of the above): never cancel blindly
  if (!out.length) {
    bills.rows
      .filter((b) => r2(b.pending_amount) < r2(b.bill_amount) - 0.009)
      .forEach((b) => out.push({ type: "BILL_ADJUSTED", voucher_no: b.reference_no || `bill #${b.id}`, id: Number(b.id),
        amount: r2(Number(b.bill_amount) - Number(b.pending_amount)) }));
  }
  return out;
};

// receipt that posts an ABS advance payment: the advance would stay counted on the booking
const linkedToReceipt = async (conn, receiptId) => {
  const rows = await maybe(conn,
    `SELECT p.id, b.booking_no AS voucher_no, p.amount
       FROM abs_payments p LEFT JOIN abs_bookings b ON b.id = p.booking_id
      WHERE p.receipt_id = ? AND p.status = 'POSTED'`, [receiptId]);
  return rows.map((r) => ({ type: "ABS_PAYMENT", voucher_no: r.voucher_no || `payment #${r.id}`, id: Number(r.id), amount: r2(r.amount) }));
};

// cancelling a voucher that BROUGHT stock in (purchase, credit note) must not leave it negative
const stockShortfalls = async (conn, type, id) => {
  if (!["PURCHASE", "CREDIT_NOTE"].includes(type)) return [];
  const [rows] = await conn.query(
    `SELECT st.stock_item_id, st.godown_id, st.batch_no, SUM(st.qty_in) AS qty_in, MAX(si.item_name) AS item_name
       FROM stock_transactions st LEFT JOIN stock_items si ON si.id = st.stock_item_id
      WHERE st.reference_type = ? AND st.reference_id = ? AND st.qty_in > 0
      GROUP BY st.stock_item_id, st.godown_id, st.batch_no`,
    [type, id]
  );
  const out = [];
  for (const r of rows) {
    const params = [r.stock_item_id, r.godown_id];
    let batch = "";
    if (r.batch_no !== null && r.batch_no !== undefined && r.batch_no !== "") { batch = " AND st.batch_no = ?"; params.push(r.batch_no); }
    const [[s]] = await conn.query(
      `SELECT COALESCE(SUM(st.qty_in), 0) - COALESCE(SUM(st.qty_out), 0) AS available
         FROM stock_transactions st
        WHERE st.stock_item_id = ? AND st.godown_id <=> ?${batch} AND ${VC.activeStock("st")}`,
      params
    );
    const after = Number(s.available) - Number(r.qty_in);
    if (after < -0.0005) {
      out.push({ type: "STOCK", voucher_no: `${r.item_name || `item #${r.stock_item_id}`}${r.batch_no ? ` (batch ${r.batch_no})` : ""}`,
        id: Number(r.stock_item_id), amount: Math.round(after * 1000) / 1000 });
    }
  }
  return out;
};

// ------------------------------------------------------------------ load
const loadVoucher = async (conn, type, id, { lock = false } = {}) => {
  const c = CONFIG[type];
  const [rows] = await conn.query(`SELECT * FROM ${c.table} WHERE id = ?${lock ? " FOR UPDATE" : ""}`, [id]);
  if (!rows.length) throw new VoucherCancelError(404, `${c.label} voucher not found`, "NOT_FOUND");
  const v = rows[0];
  const [lt] = await conn.query(
    `SELECT id, ledger_id, entry_type, amount, is_cancelled FROM ledger_transactions
      WHERE transaction_type = ? AND reference_id = ?${lock ? " FOR UPDATE" : ""}`,
    [type, id]
  );
  return { c, v, lt };
};

const linkedFor = async (conn, type, v) => {
  if (type === "SALES" || type === "PURCHASE") {
    const bills = await ownBills(conn, type, v.id);
    return { bills, linked: [...(await linkedToBills(conn, type, v, bills)), ...(await stockShortfalls(conn, type, v.id))] };
  }
  if (type === "RECEIPT") return { bills: null, linked: await linkedToReceipt(conn, v.id) };
  return { bills: null, linked: await stockShortfalls(conn, type, v.id) };
};

const describe = (type, c, v, lt) => ({
  voucher_type: type,
  voucher_label: c.label,
  voucher_id: Number(v.id),
  voucher_no: v.voucher_no || null,
  voucher_date: day(v[c.date]),
  party_ledger_id: c.party ? Number(v[c.party]) || null : null,
  amount: r2(v[c.amount]),
  ledger_entries: lt.length,
});

const isCancelledNow = (c, v, lt) => lt.some((r) => Number(r.is_cancelled) === 1) || (c.hasStatus && String(v.status || "").toUpperCase() === "CANCELLED");

// ------------------------------------------------------------------ preview (no change)
// What would happen: voucher, already cancelled?, blockers, and the bills that would get money back.
const preview = async (conn, rawType, id) => {
  const type = checkType(rawType);
  const { c, v, lt } = await loadVoucher(conn, type, id);
  const info = describe(type, c, v, lt);
  if (isCancelledNow(c, v, lt)) {
    return { ...info, is_cancelled: true, can_cancel: false, linked: [], restores: [], cancellation: await getCancellation(conn, type, id) };
  }
  if (!lt.length) return { ...info, is_cancelled: false, can_cancel: false, linked: [], restores: [], problem: "This voucher has no posted ledger entries." };
  const { linked } = await linkedFor(conn, type, v);
  const restores = await restorePlan(conn, type, v.id, info.party_ledger_id);
  return { ...info, is_cancelled: false, can_cancel: linked.length === 0, linked, restores: restores.map(({ table, id: bid, amount, reference_no }) => ({ bill: table === "sales_bill_references" ? "Sales bill" : "Purchase bill", id: bid, reference_no, amount })) };
};

// bills a receipt / payment / note / journal gives money back to: [{ table, id, amount, reference_no }]
const restorePlan = async (conn, type, id) => {
  const out = [];
  const push = (table, rows) => rows.forEach((r) => out.push({ table, id: Number(r.bill_id), amount: r2(r.amount), reference_no: r.reference_no || null }));
  if (type === "RECEIPT") {
    push("sales_bill_references", await maybe(conn,
      `SELECT rbr.sales_bill_reference_id AS bill_id, SUM(rbr.reference_amount) AS amount, MAX(sbr.reference_no) AS reference_no
         FROM receipt_bill_references rbr LEFT JOIN sales_bill_references sbr ON sbr.id = rbr.sales_bill_reference_id
        WHERE rbr.receipt_id = ? AND rbr.reference_type = 'AGST REF' AND rbr.sales_bill_reference_id IS NOT NULL
        GROUP BY rbr.sales_bill_reference_id`, [id]));
  } else if (type === "PAYMENT") {
    push("purchase_bill_references", await maybe(conn,
      `SELECT pbr.purchase_bill_reference_id AS bill_id, SUM(pbr.reference_amount) AS amount, MAX(b.reference_no) AS reference_no
         FROM payment_bill_references pbr LEFT JOIN purchase_bill_references b ON b.id = pbr.purchase_bill_reference_id
        WHERE pbr.payment_id = ? AND pbr.reference_type = 'AGST REF' AND pbr.purchase_bill_reference_id IS NOT NULL
        GROUP BY pbr.purchase_bill_reference_id`, [id]));
  } else if (type === "CREDIT_NOTE") {
    push("sales_bill_references", await maybe(conn,
      `SELECT cnbr.sales_bill_reference_id AS bill_id, SUM(cnbr.amount) AS amount, MAX(sbr.reference_no) AS reference_no
         FROM credit_note_bill_references cnbr LEFT JOIN sales_bill_references sbr ON sbr.id = cnbr.sales_bill_reference_id
        WHERE cnbr.credit_note_id = ? AND cnbr.sales_bill_reference_id IS NOT NULL
        GROUP BY cnbr.sales_bill_reference_id`, [id]));
  } else if (type === "DEBIT_NOTE") {
    push("purchase_bill_references", await maybe(conn,
      `SELECT dnbr.purchase_bill_reference_id AS bill_id, SUM(dnbr.amount) AS amount, MAX(b.reference_no) AS reference_no
         FROM debit_note_bill_references dnbr LEFT JOIN purchase_bill_references b ON b.id = dnbr.purchase_bill_reference_id
        WHERE dnbr.debit_note_id = ? AND dnbr.purchase_bill_reference_id IS NOT NULL
        GROUP BY dnbr.purchase_bill_reference_id`, [id]));
  } else if (type === "JOURNAL") {
    // a journal stores only the bill number: matched to the sales / purchase bill of the same ledger
    const refs = await maybe(conn,
      `SELECT jbr.reference_no, jbr.ledger_id, SUM(jbr.amount) AS amount
         FROM journal_bill_references jbr INNER JOIN journal_entries je ON je.id = jbr.journal_entry_id
        WHERE je.journal_id = ? AND jbr.reference_type = 'AGST REF' AND jbr.reference_no IS NOT NULL
        GROUP BY jbr.reference_no, jbr.ledger_id`, [id]);
    for (const r of refs) {
      const [s] = await conn.query(`SELECT id FROM sales_bill_references WHERE reference_no = ? AND ledger_id = ? ORDER BY id LIMIT 1`, [r.reference_no, r.ledger_id]);
      if (s.length) { out.push({ table: "sales_bill_references", id: Number(s[0].id), amount: r2(r.amount), reference_no: r.reference_no }); continue; }
      const p = await maybe(conn, `SELECT id FROM purchase_bill_references WHERE reference_no = ? AND ledger_id = ? ORDER BY id LIMIT 1`, [r.reference_no, r.ledger_id]);
      if (p.length) out.push({ table: "purchase_bill_references", id: Number(p[0].id), amount: r2(r.amount), reference_no: r.reference_no });
    }
  }
  return out.filter((x) => x.id > 0 && x.amount > 0);
};

// ------------------------------------------------------------------ ADR (additional discount) used by a sale
const releaseAdr = async (conn, saleId, voucherNo, userId, reason) => {
  const rows = await maybe(conn,
    `SELECT id, request_id, request_item_id, qty, discount_amount FROM adr_utilizations
      WHERE sale_id = ? AND status = 'CONSUMED' FOR UPDATE`, [saleId]);
  const released = [];
  for (const r of rows) {
    const [res] = await conn.query(
      `UPDATE adr_utilizations SET status = 'RELEASED', live_key = NULL, released_by = ?, released_at = NOW(), release_reason = ?
        WHERE id = ? AND status = 'CONSUMED'`,
      [userId || null, `Sales voucher ${voucherNo || saleId} cancelled: ${reason}`.slice(0, 500), r.id]
    );
    if (!res.affectedRows) continue;
    await conn.query(
      `UPDATE adr_request_items SET used_qty = GREATEST(used_qty - ?, 0), used_amount = GREATEST(used_amount - ?, 0) WHERE id = ?`,
      [Number(r.qty) || 0, r2(r.discount_amount), r.request_item_id]
    );
    await conn.query(
      `UPDATE adr_requests SET utilized_discount_value = GREATEST(utilized_discount_value - ?, 0) WHERE id = ?`,
      [r2(r.discount_amount), r.request_id]
    );
    await conn.query(
      `INSERT INTO adr_history (request_id, request_item_id, event, actor_id, actor_role, remarks, data_json)
       VALUES (?, ?, 'RELEASED', ?, 'ACCOUNTS', ?, ?)`,
      [r.request_id, r.request_item_id, userId || null, `Sales voucher ${voucherNo || saleId} cancelled — discount released`,
        JSON.stringify({ sale_id: saleId, voucher_no: voucherNo || null, utilization_id: r.id, qty: Number(r.qty), discount_amount: r2(r.discount_amount) })]
    );
    released.push({ utilization_id: Number(r.id), request_id: Number(r.request_id), qty: Number(r.qty), discount_amount: r2(r.discount_amount) });
  }
  return released;
};

// ------------------------------------------------------------------ cancel
// conn must be inside a transaction (the caller commits / rolls back)
const cancelVoucher = async (conn, { type: rawType, id, reason, userId, source = "CRM" }) => {
  const type = checkType(rawType);
  const why = String(reason || "").trim();
  if (why.length < 3) throw new VoucherCancelError(400, "Give the reason for cancelling (at least 3 characters)", "REASON_REQUIRED");
  if (!(await hasLogTable(conn))) {
    throw new VoucherCancelError(503, "Voucher cancellation is not set up yet: run sql/DV1_voucher_cancellation.sql", "NOT_SET_UP");
  }
  const { c, v, lt } = await loadVoucher(conn, type, id, { lock: true });
  if (isCancelledNow(c, v, lt)) throw new VoucherCancelError(409, `${c.label} ${v.voucher_no || `#${id}`} is already cancelled`, "ALREADY_CANCELLED");
  if (!lt.length) throw new VoucherCancelError(409, "This voucher has no posted ledger entries, so there is nothing to cancel", "NOT_POSTED");

  const { bills, linked } = await linkedFor(conn, type, v);
  if (linked.length) {
    const list = linked.map((l) => `${LINK_LABEL[l.type] || l.type} ${l.voucher_no}`).join(", ");
    const msg = linked.some((l) => l.type === "STOCK")
      ? `Cannot cancel: the stock would go below zero for ${list}. Cancel or correct the later sales first.`
      : `Cannot cancel ${c.label} ${v.voucher_no || `#${id}`}: ${list} ${linked.length === 1 ? "is" : "are"} linked to it. Cancel ${linked.length === 1 ? "it" : "them"} first.`;
    throw new VoucherCancelError(409, msg, "LINKED_VOUCHERS", { linked });
  }

  const details = { ledger_entries: lt.map((r) => ({ id: Number(r.id), ledger_id: Number(r.ledger_id), entry_type: r.entry_type, amount: r2(r.amount) })) };

  // 1) ledger entries (the voucher stops counting in every balance and ledger report)
  const [up] = await conn.query(
    `UPDATE ledger_transactions SET is_cancelled = 1, cancelled_at = NOW(), cancelled_by = ?
      WHERE transaction_type = ? AND reference_id = ? AND is_cancelled = 0`,
    [userId || null, type, id]
  );
  if (up.affectedRows !== lt.length) throw new VoucherCancelError(409, "The voucher changed while cancelling; please try again", "CONFLICT");

  // 2) the voucher's own status
  if (c.hasStatus && (await statusAllowsCancelled(conn, c.table))) {
    await conn.query(`UPDATE ${c.table} SET status = 'CANCELLED' WHERE id = ?`, [id]);
    details.status_before = v.status || null;
  }

  // 3) its own bill (sales / purchase): nothing left to collect or pay
  if (bills && bills.rows.length) {
    details.bills_voided = bills.rows.map((b) => ({ table: bills.table, id: Number(b.id), reference_no: b.reference_no, bill_amount: r2(b.bill_amount), pending_before: r2(b.pending_amount), status_before: b.status }));
    const setStatus = (await statusAllowsCancelled(conn, bills.table)) ? ", status = 'CANCELLED'" : "";
    await conn.query(`UPDATE ${bills.table} SET pending_amount = 0${setStatus} WHERE id IN (?)`, [bills.rows.map((b) => b.id)]);
  }

  // 4) money back to the bills it was adjusted against (receipt / payment / notes / journal)
  const plan = await restorePlan(conn, type, id);
  if (plan.length) {
    const before = [
      ...(await billSnapshot(conn, "sales_bill_references", plan.filter((p) => p.table === "sales_bill_references").map((p) => p.id))).map((b) => ({ table: "sales_bill_references", ...b })),
      ...(await billSnapshot(conn, "purchase_bill_references", plan.filter((p) => p.table === "purchase_bill_references").map((p) => p.id))).map((b) => ({ table: "purchase_bill_references", ...b })),
    ];
    for (const p of plan) await restoreBill(conn, p.table, p.id, p.amount);
    details.bills_restored = plan.map((p) => ({ ...p, before: before.find((b) => b.table === p.table && b.id === p.id) || null }));
  }

  // 5) additional discount used by a sales invoice is released
  if (type === "SALES") {
    const adr = await releaseAdr(conn, id, v.voucher_no, userId, why);
    if (adr.length) details.adr_released = adr;
  }

  // 6) history row (UNIQUE per voucher: a second cancel can never be written)
  const info = describe(type, c, v, lt);
  const [ins] = await conn.query(
    `INSERT INTO voucher_cancellations (voucher_type, voucher_id, voucher_no, voucher_date, party_ledger_id, amount, reason, cancelled_by, source, details_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [type, id, info.voucher_no, info.voucher_date, info.party_ledger_id, info.amount, why.slice(0, 500), userId || null, source, JSON.stringify(details)]
  );
  return { ...info, cancellation_id: ins.insertId, reason: why, ...details };
};

const LINK_LABEL = {
  RECEIPT: "Receipt", PAYMENT: "Payment", CREDIT_NOTE: "Credit Note", DEBIT_NOTE: "Debit Note", JOURNAL: "Journal",
  ABS_ADVANCE: "ABS advance of booking", ABS_PAYMENT: "ABS advance payment of booking", BILL_ADJUSTED: "an adjustment on bill", STOCK: "",
};

// ------------------------------------------------------------------ history
const parseDetails = (raw) => { try { return raw ? JSON.parse(raw) : null; } catch (_) { return null; } };

const getCancellation = async (conn, rawType, id) => {
  const type = checkType(rawType);
  const rows = await maybe(conn,
    `SELECT vc.*, u.name AS cancelled_by_name FROM voucher_cancellations vc LEFT JOIN users u ON u.id = vc.cancelled_by
      WHERE vc.voucher_type = ? AND vc.voucher_id = ?`, [type, id]);
  if (!rows.length) {
    // cancelled with the old button (before DV1): only the ledger flag is known
    const [lt] = await conn.query(
      `SELECT lt.cancelled_at, lt.cancelled_by, u.name AS cancelled_by_name FROM ledger_transactions lt LEFT JOIN users u ON u.id = lt.cancelled_by
        WHERE lt.transaction_type = ? AND lt.reference_id = ? AND lt.is_cancelled = 1 ORDER BY lt.id LIMIT 1`, [type, id]);
    if (!lt.length) return null;
    return { voucher_type: type, voucher_id: Number(id), reason: null, source: "LEGACY", cancelled_at: lt[0].cancelled_at, cancelled_by: lt[0].cancelled_by, cancelled_by_name: lt[0].cancelled_by_name || null, details: null };
  }
  const r = rows[0];
  return { ...r, id: Number(r.id), voucher_id: Number(r.voucher_id), amount: r2(r.amount), details: parseDetails(r.details_json), details_json: undefined };
};

const listCancellations = async (conn, { type, from, to, search, page = 1, limit = 20 }) => {
  const where = ["1 = 1"];
  const params = [];
  if (type) { where.push("vc.voucher_type = ?"); params.push(checkType(type)); }
  if (from) { where.push("vc.cancelled_at >= ?"); params.push(from); }
  if (to) { where.push("vc.cancelled_at < DATE_ADD(?, INTERVAL 1 DAY)"); params.push(to); }
  if (search) { where.push("(vc.voucher_no LIKE ? OR vc.reason LIKE ? OR l.ledger_name LIKE ?)"); params.push(`%${search}%`, `%${search}%`, `%${search}%`); }
  const lim = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const pg = Math.max(Number(page) || 1, 1);
  const base = `FROM voucher_cancellations vc LEFT JOIN users u ON u.id = vc.cancelled_by LEFT JOIN ledgers l ON l.id = vc.party_ledger_id WHERE ${where.join(" AND ")}`;
  try {
    const [[{ total }]] = await conn.query(`SELECT COUNT(*) AS total ${base}`, params);
    const [rows] = await conn.query(
      `SELECT vc.id, vc.voucher_type, vc.voucher_id, vc.voucher_no, DATE_FORMAT(vc.voucher_date, '%Y-%m-%d') AS voucher_date,
              vc.amount, vc.reason, vc.source, vc.cancelled_at, u.name AS cancelled_by_name, l.ledger_name AS party_name
         ${base} ORDER BY vc.cancelled_at DESC, vc.id DESC LIMIT ? OFFSET ?`,
      [...params, lim, (pg - 1) * lim]
    );
    return { rows: rows.map((r) => ({ ...r, amount: r2(r.amount), voucher_label: CONFIG[r.voucher_type] ? CONFIG[r.voucher_type].label : r.voucher_type })), total: Number(total) || 0, page: pg, limit: lim, totalPages: Math.max(Math.ceil((Number(total) || 0) / lim), 1) };
  } catch (e) {
    if (NO_TABLE(e)) return { rows: [], total: 0, page: pg, limit: lim, totalPages: 1, not_set_up: true };
    throw e;
  }
};

module.exports = { CONFIG, TYPES, VoucherCancelError, checkType, preview, cancelVoucher, getCancellation, listCancellations, restoreBill, _statusCache: statusCache };

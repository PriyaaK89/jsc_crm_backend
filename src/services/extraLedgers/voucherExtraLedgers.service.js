// services/extraLedgers/voucherExtraLedgers.service.js — NEW (1 Jan 2027, Package 12)
// Extra Ledger rows of PURCHASE and DEBIT NOTE vouchers (same rows and rules as Sales / Credit Note:
// ledger + amount + Plus / Less + comments; a row with an amount must have a ledger).
//
//   Purchase:   supplier Cr total | Purchase Dr subtotal        | GST Dr | PLUS -> ledger Dr, MINUS -> ledger Cr
//   Debit Note: supplier Dr total | Purchase Return Cr subtotal | GST Cr | PLUS -> ledger Cr, MINUS -> ledger Dr
//   total = subtotal + tax + PLUS rows - MINUS rows, so the voucher always balances.
//   e.g. Purchase, supplier charges freight 500: PLUS TRANSPORT FRIGHT 500 -> freight Dr 500
//        Purchase, supplier gives a cash discount 300: MINUS CASH DISCOUNT 300 -> discount Cr 300
//
// Before Package 12 a purchase's extra ledgers were added to the supplier's credit but never posted
// or stored (the voucher did not balance). Now they are posted and kept in purchase_extra_ledgers /
// debit_note_extra_ledgers (sql/PX1). Without those tables a voucher WITHOUT extra rows saves exactly
// as before; one WITH extra rows is refused (nothing is dropped silently).
const { assertExtraLedgers } = require("../../utils/extraLedgerCheck");

const TYPES = {
  PURCHASE: { table: "purchase_extra_ledgers", key: "purchase_id", plus: "Dr", minus: "Cr", sql: "sql/PX1", label: "purchases" },
  DEBIT_NOTE: { table: "debit_note_extra_ledgers", key: "debit_note_id", plus: "Cr", minus: "Dr", sql: "sql/PX1", label: "debit notes" },
};

const r2 = (v) => Math.round(Number(v || 0) * 100) / 100;
const NO_TABLE = (e) => e && (e.code === "ER_NO_SUCH_TABLE" || /no such table|doesn't exist/i.test(String(e.message || "")));
const fail = (message, code) => {
  const e = new Error(message);
  e.code = code;
  e.status = 400;
  return e;
};
const cfgOf = (type) => {
  const c = TYPES[type];
  if (!c) throw new Error(`No extra ledgers for ${type}`);
  return c;
};

// the rows as sent: JSON string (multipart form) or array (payload)
const parse = (raw) => {
  if (Array.isArray(raw)) return raw;
  if (raw === undefined || raw === null || raw === "") return [];
  if (typeof raw === "string") {
    try {
      const v = JSON.parse(raw);
      return Array.isArray(v) ? v : [];
    } catch (e) {
      throw fail("Extra ledgers could not be read", "EXTRA_LEDGER_INVALID");
    }
  }
  return [];
};

// rows to post: a ledger and an amount (empty rows ignored); no ledger + amount -> 400 EXTRA_LEDGER_REQUIRED
const rowsToPost = (raw) => {
  const list = parse(raw);
  assertExtraLedgers(list);
  return list
    .filter((r) => r && r.ledger_id && Number(r.ledger_id) > 0 && Number(r.amount) > 0)
    .map((r) => ({
      ledger_id: Number(r.ledger_id),
      amount: r2(r.amount),
      operation: String(r.operation || "PLUS").toUpperCase() === "MINUS" ? "MINUS" : "PLUS",
      comments: r.comments === undefined || r.comments === null ? "" : String(r.comments),
    }));
};

const netOf = (rows) => r2(rows.reduce((s, r) => s + (r.operation === "MINUS" ? -r.amount : r.amount), 0));

const hasTable = async (conn, type) => {
  try {
    await conn.query(`SELECT id FROM ${cfgOf(type).table} WHERE 1 = 0`);
    return true;
  } catch (e) {
    if (NO_TABLE(e)) return false;
    throw e;
  }
};

// checked BEFORE anything is written: table present, and the total includes the rows
// (total = subtotal + tax + net). Returns the rows to post ([] = nothing to do, the old behaviour).
exports.prepare = async (conn, type, data) => {
  const c = cfgOf(type);
  const rows = rowsToPost(data.extra_ledgers);
  if (!rows.length) return [];
  if (!(await hasTable(conn, type))) {
    throw fail(`Extra ledgers for ${c.label} need the database update ${c.sql}. Please ask the admin to run it, or remove the extra ledger rows.`, "EXTRA_LEDGER_TABLE_MISSING");
  }
  const tax = data.tax_total !== undefined && data.tax_total !== null && data.tax_total !== ""
    ? Number(data.tax_total)
    : Number(data.igst_total || 0) + Number(data.cgst_total || 0) + Number(data.sgst_total || 0);
  const net = netOf(rows);
  const expected = r2(Number(data.subtotal || 0) + tax + net);
  const total = r2(data.total_amount);
  if (Math.abs(total - expected) > 0.05) {
    throw fail(`The total ₹${total.toFixed(2)} does not include the extra ledgers: it should be ₹${expected.toFixed(2)} (items + tax ${net < 0 ? "-" : "+"} ₹${Math.abs(net).toFixed(2)}). Please refresh and try again.`, "EXTRA_LEDGER_TOTAL_MISMATCH");
  }
  return rows;
};

// saves the rows and their ledger lines (after the voucher header exists)
exports.save = async (conn, type, { rows, voucherId, voucherNo, voucherTypeId, date, createdBy, insertLedgerTransaction }) => {
  const c = cfgOf(type);
  for (const row of rows || []) {
    await conn.query(
      `INSERT INTO ${c.table} ( ${c.key}, ledger_id, amount, operation, comments ) VALUES ( ?,?,?,?,? )`,
      [voucherId, row.ledger_id, row.amount, row.operation, row.comments],
    );
    await insertLedgerTransaction(conn, {
      transaction_type: type,
      reference_id: voucherId,
      voucher_no: voucherNo,
      voucher_type_id: voucherTypeId,
      transaction_date: date,
      ledger_id: row.ledger_id,
      entry_type: row.operation === "PLUS" ? c.plus : c.minus,
      amount: row.amount,
      remarks: row.comments,
      created_by: createdBy,
    });
  }
};

// the rows of one voucher with ledger names and signed amounts (invoice / edit); [] without the table
exports.listFor = async (conn, type, voucherId) => {
  const c = cfgOf(type);
  try {
    const [rows] = await conn.query(
      `SELECT x.id, x.${c.key} AS voucher_id, x.ledger_id, l.ledger_name, x.amount, x.operation, x.comments
         FROM ${c.table} x LEFT JOIN ledgers l ON l.id = x.ledger_id
        WHERE x.${c.key} = ? ORDER BY x.id`,
      [voucherId],
    );
    return rows.map((r) => ({ ...r, amount: Number(r.amount), signed_amount: r.operation === "MINUS" ? -Number(r.amount) : Number(r.amount) }));
  } catch (e) {
    if (NO_TABLE(e)) return [];
    throw e;
  }
};

exports.TYPES = TYPES;
exports._internals = { parse, rowsToPost, netOf };

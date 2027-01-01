// services/creditNote/creditNoteExtraLedgers.service.js — NEW (1 Jan 2027, Package 10)
// Extra Ledger rows of a Credit Note: the same rows and rules as Sales (ledger + amount + Plus / Less
// + comments; a row with an amount must have a ledger), posted the other way round because a credit
// note reverses a sale:
//   Sales:       party Dr total  | Sales Cr subtotal        | GST Cr | PLUS -> ledger Cr, MINUS -> ledger Dr
//   Credit Note: party Cr total  | Sales Return Dr subtotal | GST Dr | PLUS -> ledger Dr, MINUS -> ledger Cr
//   total = subtotal + tax + PLUS rows - MINUS rows, so the voucher always balances.
//   e.g. freight recovered from the party on a return: MINUS TRANSPORT FRIGHT 460
//        -> party credited 460 less, TRANSPORT FRIGHT Cr 460.
// Rows are kept in credit_note_extra_ledgers (sql/CNX1). Without that table a credit note WITHOUT
// extra rows saves exactly as before; one WITH extra rows is refused (nothing is lost silently).
// Used by the direct create (creditNote.controller) and the approval posting
// (createCreditNoteTransaction.service).
const { assertExtraLedgers } = require("../../utils/extraLedgerCheck");

const TABLE = "credit_note_extra_ledgers";
const r2 = (v) => Math.round(Number(v || 0) * 100) / 100;
const NO_TABLE = (e) => e && (e.code === "ER_NO_SUCH_TABLE" || /no such table|doesn't exist/i.test(String(e.message || "")));
const fail = (message, code) => {
  const e = new Error(message);
  e.code = code;
  e.status = 400;
  return e;
};

// the rows as sent: JSON string (multipart form) or array (approval payload)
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

// the rows that are posted: a ledger and an amount (empty rows are ignored, as in Sales).
// A row with an amount and no ledger -> 400 EXTRA_LEDGER_REQUIRED (same message as Sales).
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

// + PLUS rows - MINUS rows
const netOf = (rows) => r2(rows.reduce((s, r) => s + (r.operation === "MINUS" ? -r.amount : r.amount), 0));

const hasTable = async (conn) => {
  try {
    await conn.query(`SELECT id FROM ${TABLE} WHERE 1 = 0`);
    return true;
  } catch (e) {
    if (NO_TABLE(e)) return false;
    throw e;
  }
};

// checks done BEFORE anything is written: table present, and the credit note total includes the rows
// (total = subtotal + tax + net). Returns the rows to post ([] = nothing to do, the old behaviour).
exports.prepare = async (conn, data) => {
  const rows = rowsToPost(data.extra_ledgers);
  if (!rows.length) return [];
  if (!(await hasTable(conn))) {
    throw fail("Extra ledgers for credit notes need the database update sql/CNX1. Please ask the admin to run it, or remove the extra ledger rows.", "EXTRA_LEDGER_TABLE_MISSING");
  }
  const tax = data.tax_total !== undefined && data.tax_total !== null && data.tax_total !== ""
    ? Number(data.tax_total)
    : Number(data.igst_total || 0) + Number(data.cgst_total || 0) + Number(data.sgst_total || 0);
  const expected = r2(Number(data.subtotal || 0) + tax + netOf(rows));
  const total = r2(data.total_amount);
  if (Math.abs(total - expected) > 0.05) {
    throw fail(`The credit note total ₹${total.toFixed(2)} does not include the extra ledgers: it should be ₹${expected.toFixed(2)} (items + tax ${netOf(rows) < 0 ? "-" : "+"} ₹${Math.abs(netOf(rows)).toFixed(2)}). Please refresh and try again.`, "EXTRA_LEDGER_TOTAL_MISMATCH");
  }
  return rows;
};

// saves the rows and their ledger lines (call after the credit note header is created)
exports.save = async (conn, { rows, creditNoteId, voucherNo, voucherTypeId, date, createdBy, insertLedgerTransaction }) => {
  for (const row of rows || []) {
    await conn.query(
      `INSERT INTO ${TABLE} ( credit_note_id, ledger_id, amount, operation, comments ) VALUES ( ?,?,?,?,? )`,
      [creditNoteId, row.ledger_id, row.amount, row.operation, row.comments],
    );
    await insertLedgerTransaction(conn, {
      transaction_type: "CREDIT_NOTE",
      reference_id: creditNoteId,
      voucher_no: voucherNo,
      voucher_type_id: voucherTypeId,
      transaction_date: date,
      ledger_id: row.ledger_id,
      entry_type: row.operation === "PLUS" ? "Dr" : "Cr", // reversed from Sales (see the top of this file)
      amount: row.amount,
      remarks: row.comments,
      created_by: createdBy,
    });
  }
};

// the rows of one credit note with ledger names and signed amounts (invoice / edit). [] without the table.
exports.listFor = async (conn, creditNoteId) => {
  try {
    const [rows] = await conn.query(
      `SELECT x.id, x.credit_note_id, x.ledger_id, l.ledger_name, x.amount, x.operation, x.comments
         FROM ${TABLE} x LEFT JOIN ledgers l ON l.id = x.ledger_id
        WHERE x.credit_note_id = ? ORDER BY x.id`,
      [creditNoteId],
    );
    return rows.map((r) => ({ ...r, amount: Number(r.amount), signed_amount: r.operation === "MINUS" ? -Number(r.amount) : Number(r.amount) }));
  } catch (e) {
    if (NO_TABLE(e)) return [];
    throw e;
  }
};

exports._internals = { parse, rowsToPost, netOf, TABLE };

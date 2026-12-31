// services/creditNote/creditNoteBillRefs.service.js — NEW (31 Dec 2026)
// Bill-wise details of a credit note, the same row types as Receipt's Bill Wise Details:
//   AGST REF    adjusts a sales bill (its pending amount goes down)
//   NEW REF     a new reference (no bill is changed)
//   ADVANCE     an advance (no bill is changed)
//   ON ACCOUNT  not adjusted against any bill (no bill is changed)
// An Agst Ref amount above the bill's pending is cut to the pending; the rest is kept as On Account
// (before, the rest was lost). Used by the direct create and by the approval posting.
// Without sql/CN1 (no reference_type column yet) everything works exactly as before:
// only Agst Ref rows are saved, the old way.
// CHANGED (31 Dec 2026, fix) — real-world rules, when the credit note value (totalAmount) is given:
//   - the rows can never add up to MORE than the credit note value (refused: a credit note cannot
//     credit more than the returned stock is worth)
//   - an Agst Ref takes at most the bill's pending; the part above it is kept On Account
//   - whatever the rows do not cover is kept On Account, so the rows always equal the credit note value
const creditNoteModel = require("../../models/creditNote.model");

const TYPES = ["AGST REF", "NEW REF", "ADVANCE", "ON ACCOUNT"];
const r2 = (v) => Math.round(Number(v || 0) * 100) / 100;
const fail = (msg) => { const e = new Error(msg); e.code = "INVALID_BILL_REFERENCE"; return e; };

// checked on every save (one tiny query), so running sql/CN1 needs no restart
const hasTypeColumns = async (conn) => {
  try {
    await conn.query("SELECT reference_type, reference_no, due_date FROM credit_note_bill_references WHERE 1 = 0");
    return true;
  } catch (e) {
    if (e.code === "ER_BAD_FIELD_ERROR" || /unknown column|no such column/i.test(String(e.message))) return false;
    throw e;
  }
};

const typeOf = (row) => {
  let t = String(row.reference_type || (row.sales_bill_reference_id ? "AGST REF" : "ON ACCOUNT")).trim().toUpperCase();
  if (t === "AGAINST REF") t = "AGST REF";
  if (!TYPES.includes(t)) throw fail(`Unknown bill reference type: ${row.reference_type}`);
  return t;
};

exports.saveBillReferences = async (conn, { creditNoteId, customerLedgerId, billReferences, totalAmount }) => {
  const rows = Array.isArray(billReferences) ? billReferences : [];
  const typed = await hasTypeColumns(conn);
  // NEW (31 Dec 2026, fix): the credit note value the rows share out (not given -> no value checks, as before)
  const value = Number.isFinite(Number(totalAmount)) && totalAmount !== null && totalAmount !== "" ? r2(totalAmount) : null;

  if (!typed) {
    // database without CN1: exactly the old behaviour (Agst Ref rows only)
    for (const billRef of rows) {
      if (!billRef.sales_bill_reference_id) continue;
      await creditNoteModel.insertCreditNoteBillReference(conn, {
        credit_note_id: creditNoteId,
        customer_ledger_id: customerLedgerId,
        sales_bill_reference_id: billRef.sales_bill_reference_id,
        amount: billRef.amount,
      });
      await creditNoteModel.updateSalesBillReference(conn, billRef.sales_bill_reference_id, billRef.amount);
    }
    return { typed: false };
  }

  // NEW (31 Dec 2026, fix): never more than the credit note value
  if (value !== null) {
    const asked = r2(rows.reduce((a, row) => a + Math.max(0, r2(row.amount)), 0));
    if (asked > value + 0.01) {
      throw fail(`Bill-wise amounts (₹${asked.toFixed(2)}) are more than the credit note value (₹${value.toFixed(2)}). ` +
        "A credit note can only adjust its own value; reduce the amounts.");
    }
  }

  const others = [];
  let excess = 0;
  let shared = 0; // NEW (31 Dec 2026, fix): how much of the value the rows used
  for (const raw of rows) {
    const amount = r2(raw.amount);
    if (!(amount > 0)) continue;
    const type = typeOf(raw);
    if (type === "AGST REF") {
      const billId = Number(raw.sales_bill_reference_id);
      if (!billId) throw fail("Select a bill for every Agst Ref row");
      const pending = Math.max(0, r2(await creditNoteModel.getSalesBillPendingForUpdate(conn, billId)));
      const adjust = Math.min(amount, pending);
      if (adjust > 0) {
        await creditNoteModel.insertCreditNoteBillReferenceTyped(conn, {
          credit_note_id: creditNoteId, customer_ledger_id: customerLedgerId,
          sales_bill_reference_id: billId, amount: adjust, reference_type: "AGST REF",
        });
        await creditNoteModel.updateSalesBillReference(conn, billId, adjust);
      }
      excess = r2(excess + amount - adjust);
      shared = r2(shared + amount);
      continue;
    }
    if (type === "NEW REF" && !String(raw.reference_no || "").trim()) throw fail("Enter the reference no. of every New Ref row");
    others.push({ type, amount, reference_no: raw.reference_no ? String(raw.reference_no).trim().slice(0, 100) : null,
      due_date: type === "NEW REF" && raw.due_date ? String(raw.due_date).slice(0, 10) : null });
    shared = r2(shared + amount);
  }
  // NEW (31 Dec 2026, fix): the value the rows did not cover -> On Account (the rows equal the credit note)
  if (value !== null && value - shared > 0.005) excess = r2(excess + value - shared);
  // the part of an Agst Ref above the bill's pending -> On Account
  if (excess > 0) {
    const oa = others.find((o) => o.type === "ON ACCOUNT" && !o.reference_no) || others.find((o) => o.type === "ON ACCOUNT");
    if (oa) oa.amount = r2(oa.amount + excess);
    else others.push({ type: "ON ACCOUNT", amount: excess, reference_no: null, due_date: null });
  }
  for (const o of others) {
    await creditNoteModel.insertCreditNoteBillReferenceTyped(conn, {
      credit_note_id: creditNoteId, customer_ledger_id: customerLedgerId, sales_bill_reference_id: null,
      amount: o.amount, reference_type: o.type, reference_no: o.reference_no, due_date: o.due_date,
    });
  }
  return { typed: true, moved_to_on_account: excess };
};

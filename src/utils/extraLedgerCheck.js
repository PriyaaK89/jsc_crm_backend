// utils/extraLedgerCheck.js — NEW (1 Jan 2027): an extra / additional ledger row with an amount
// must have a ledger. Before, such a row was dropped while the voucher total still counted it
// (party Dr ₹15,590, Sales Cr ₹16,050 — an unbalanced voucher). Now the voucher is refused (400)
// with a clear message. Rows with no amount and no ledger (empty rows) are still ignored.
const hasAmount = (row) => {
  if (!row || row.amount === "" || row.amount === null || row.amount === undefined) return false;
  const n = Number(row.amount);
  return !Number.isNaN(n) && n !== 0;
};
const noLedger = (row) => row.ledger_id === "" || row.ledger_id === null || row.ledger_id === undefined || Number(row.ledger_id) === 0;

const assertExtraLedgers = (rows) => {
  const list = Array.isArray(rows) ? rows : [];
  const index = list.findIndex((r) => hasAmount(r) && noLedger(r));
  if (index < 0) return;
  const amt = Math.abs(Number(list[index].amount)).toFixed(2);
  const err = new Error(`Extra ledger row ${index + 1}: select a ledger for ₹${amt}, or clear the amount.`);
  err.code = "EXTRA_LEDGER_REQUIRED";
  err.status = 400;
  throw err;
};

module.exports = { assertExtraLedgers };

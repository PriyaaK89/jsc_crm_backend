// NEW (Dec 2026): SQL pieces that leave CANCELLED vouchers out of calculations and reports.
// A cancelled voucher keeps its own row (sales, receipts, ...); its ledger_transactions rows are
// flagged is_cancelled = 1 (by the old "Cancel" button and by the new cancellation service), so the
// flag is the one source of truth for every voucher type, old cancellations included.
// The pieces need no new table or column: they work before and after sql/DV1.

const TYPES = ["SALES", "PURCHASE", "RECEIPT", "PAYMENT", "JOURNAL", "CONTRA", "CREDIT_NOTE", "DEBIT_NOTE"];
let seq = 0;
const alias = () => `vc_${(seq = (seq + 1) % 100000)}`;

const checkType = (type) => {
  if (!TYPES.includes(type)) throw new Error(`voucherCancel: unknown voucher type ${type}`);
  return type;
};

// "<idColumn> is a voucher of <type> that is NOT cancelled" (NULL ids pass, like a LEFT JOIN miss)
const active = (type, idColumn) => {
  const a = alias();
  return `NOT EXISTS (SELECT 1 FROM ledger_transactions ${a}
            WHERE ${a}.transaction_type = '${checkType(type)}' AND ${a}.reference_id = ${idColumn} AND ${a}.is_cancelled = 1)`;
};

// "<idColumn> is a cancelled voucher of <type>" (for a 0 / 1 column)
const cancelled = (type, idColumn) => {
  const a = alias();
  return `EXISTS (SELECT 1 FROM ledger_transactions ${a}
            WHERE ${a}.transaction_type = '${checkType(type)}' AND ${a}.reference_id = ${idColumn} AND ${a}.is_cancelled = 1)`;
};

// stock_transactions rows of a cancelled voucher do not count (reference_type SALES / PURCHASE /
// CREDIT_NOTE / DEBIT_NOTE = the voucher's ledger transaction_type; opening stock, manufacturing,
// transfers never match, so they always count)
const activeStock = (st = "st") => {
  const a = alias();
  return `NOT EXISTS (SELECT 1 FROM ledger_transactions ${a}
            WHERE ${a}.is_cancelled = 1 AND ${a}.reference_id = ${st}.reference_id
              AND ${a}.transaction_type = ${st}.reference_type
              AND ${st}.reference_type IN ('SALES', 'PURCHASE', 'CREDIT_NOTE', 'DEBIT_NOTE'))`;
};

module.exports = { TYPES, active, cancelled, activeStock };

const db = require("../config/db");

// NEW (29 Dec 2026): the voucher table of each type (a number already used there is skipped)
const VOUCHER_TABLE = {
  SALES: "sales",
  PURCHASE: "purchases",
  RECEIPT: "receipts",
  PAYMENT: "payments",
  JOURNAL: "journal_master",
  CONTRA: "contra_master",
  CREDIT_NOTE: "credit_notes",
  DEBIT_NOTE: "debit_notes",
};

// CHANGED (29 Dec 2026): + connection (optional). Inside the caller's transaction the voucher type
// row is LOCKED (SELECT ... FOR UPDATE) until that transaction ends, so two vouchers saved at the
// same moment can never get the same number; a number that already exists in the voucher table
// is skipped. Without a connection it works as before (used for the "next number" preview).
// After a permanent delete of the latest voucher the counter is moved back by the delete service,
// so that number (e.g. 144) is given again.
const generateVoucherNo = async (voucherType, connection = null) => {

  const runner = connection || db;
  const [voucherRows] = await runner.query(
    `
    SELECT *
    FROM voucher_types
    WHERE voucher_type = ?
      AND status = 'ACTIVE'
    LIMIT 1
    ${connection ? "FOR UPDATE" : ""}
    `,
    [voucherType]
  );

  if (!voucherRows.length) {
    throw new Error(
      `Active voucher not found for ${voucherType}`
    );
  }

  const voucher = voucherRows[0];

  const {
    id,
    prefix,
    suffix,
    numbering_method,
    current_sequence,
    starting_number,
    decimal_digit
  } = voucher;

  if (numbering_method === "MANUAL") {
    return {
      voucher_no: null,
      voucher_type_id: id,
      nextSequence: null
    };
  }

  let nextSequence;

  if (
    current_sequence &&
    current_sequence >= (starting_number || 1)
  ) {
    nextSequence = current_sequence + 1;
  } else {
    nextSequence = starting_number || 1;
  }

  // const formattedSequence = String(nextSequence).padStart( decimal_digit || 0, "0");
  const format = (seq) => {
    const formattedSequence = "0".repeat(decimal_digit || 0) + seq;

    const parts = [];
    if (prefix?.trim()) {
      parts.push(prefix.trim());
    }
    if (suffix?.trim()) {
      parts.push(suffix.trim());
    }
    parts.push(formattedSequence);
    return parts.join("/");
  };
  let voucher_no = format(nextSequence);

  // NEW (29 Dec 2026): never a number that is already used (e.g. a counter edited by hand)
  const table = VOUCHER_TABLE[String(voucherType || "").toUpperCase()];
  if (table) {
    for (let guard = 0; guard < 1000; guard += 1) {
      const [used] = await runner.query(`SELECT 1 FROM ${table} WHERE voucher_no = ? LIMIT 1`, [voucher_no]);
      if (!used.length) break;
      nextSequence += 1;
      voucher_no = format(nextSequence);
    }
  }

  return {
    voucher_no,
    voucher_type_id: id,
    nextSequence
  };
};

module.exports = generateVoucherNo;


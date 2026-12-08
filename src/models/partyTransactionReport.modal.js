const db = require("../config/db");

exports.getBillDropdown = async (transactionType, ledgerId) => {
  let query = "";
  let params = [ledgerId];

  switch (transactionType) {
    case "PURCHASE":
      query = `
                SELECT
                    id,
                    reference_no,
                    bill_amount,
                    pending_amount,
                    status
                FROM purchase_bill_references
                WHERE ledger_id = ?
                ORDER BY id DESC
            `;
      break;

    case "SALES":
      query = `
                SELECT
                    id,
                    reference_no,
                    bill_amount,
                    pending_amount,
                    status
                FROM sales_bill_references
                WHERE ledger_id = ?
                ORDER BY id DESC
            `;
      break;

    case "PAYMENT":
      query = `
                SELECT
                    id,
                    reference_no,
                    reference_amount AS bill_amount,
                    0 AS pending_amount,
                    reference_type AS status
                FROM payment_bill_references
                WHERE supplier_ledger_id = ?
                ORDER BY id DESC
            `;
      break;

    case "RECEIPT":
      query = `
                SELECT
                    id,
                    reference_no,
                    reference_amount AS bill_amount,
                    0 AS pending_amount,
                    reference_type AS status
                FROM receipt_bill_references
                WHERE customer_ledger_id = ?
                ORDER BY id DESC
            `;
      break;

    case "DEBIT_NOTE":
      query = `
                SELECT
                    id,
                    purchase_bill_reference_id AS linked_bill_id,
                    amount AS bill_amount
                FROM debit_note_bill_references
                WHERE supplier_ledger_id = ?
                ORDER BY id DESC
            `;
      break;

    case "CREDIT_NOTE":
      query = `
                SELECT
                    id,
                    sales_bill_reference_id AS linked_bill_id,
                    amount AS bill_amount
                FROM credit_note_bill_references
                WHERE customer_ledger_id = ?
                ORDER BY id DESC
            `;
      break;

    case "JOURNAL":
      query = `
                SELECT
                    id,
                    reference_no,
                    amount AS bill_amount
                FROM journal_bill_references
                WHERE ledger_id = ?
                ORDER BY id DESC
            `;
      break;

    default:
      return [];
  }

  const [rows] = await db.query(query, params);

  return rows;
};

/* ------------------------------------------------------------------ */
/* Helpers for the report. "v" is always the voucher table.            */
/* ------------------------------------------------------------------ */

// Ledger name for a ledger id column on the voucher table
const ledgerName = (column) =>
  `(SELECT ledger_name FROM ledgers WHERE id = v.${column})`;

// Payment / Receipt: party = every posted ledger except the cash/bank account
const postedPartyNames = (type) => `(
  SELECT GROUP_CONCAT(DISTINCT l.ledger_name SEPARATOR ', ')
  FROM ledger_transactions x
  JOIN ledgers l ON l.id = x.ledger_id
  WHERE x.transaction_type = '${type}'
    AND x.reference_id = v.id
    AND x.is_cancelled = 0
    AND x.ledger_id <> v.account_ledger_id
)`;

const postedPartyFilter = (type) => `EXISTS (
  SELECT 1
  FROM ledger_transactions x
  WHERE x.transaction_type = '${type}'
    AND x.reference_id = v.id
    AND x.is_cancelled = 0
    AND x.ledger_id = ?
)`;

// Journal: ledger names on one side (Dr or Cr)
const journalNames = (entryType) => `(
  SELECT GROUP_CONCAT(DISTINCT l.ledger_name SEPARATOR ', ')
  FROM journal_entries e
  JOIN ledgers l ON l.id = e.ledger_id
  WHERE e.journal_id = v.id
    AND e.entry_type = '${entryType}'
)`;

const VOUCHER_CONFIG = {
  SALES: {
    table: "sales",
    dateColumn: "sales_date",
    amountColumn: "total_amount",
    hasStatus: true,
    partyName: ledgerName("customer_ledger_id"),
    subLedger: ledgerName("sales_ledger_id"),
    entryType: "'Dr'",
    partyFilter: "v.customer_ledger_id = ?",
    billTable: "sales_bill_references",
    billKey: "sale_id",
  },
  PURCHASE: {
    table: "purchases",
    dateColumn: "purchase_date",
    amountColumn: "total_amount",
    hasStatus: true,
    partyName: ledgerName("supplier_ledger_id"),
    subLedger: ledgerName("purchase_ledger_id"),
    entryType: "'Cr'",
    partyFilter: "v.supplier_ledger_id = ?",
    billTable: "purchase_bill_references",
    billKey: "purchase_id",
  },
  CREDIT_NOTE: {
    table: "credit_notes",
    dateColumn: "credit_note_date",
    amountColumn: "total_amount",
    hasStatus: true,
    partyName: ledgerName("customer_ledger_id"),
    subLedger: ledgerName("sales_return_ledger_id"),
    entryType: "'Cr'",
    partyFilter: "v.customer_ledger_id = ?",
  },
  DEBIT_NOTE: {
    table: "debit_notes",
    dateColumn: "debit_note_date",
    amountColumn: "total_amount",
    hasStatus: true,
    partyName: ledgerName("supplier_ledger_id"),
    subLedger: ledgerName("purchase_return_ledger_id"),
    entryType: "'Dr'",
    partyFilter: "v.supplier_ledger_id = ?",
  },
  RECEIPT: {
    table: "receipts",
    dateColumn: "receipt_date",
    amountColumn: "total_amount",
    hasStatus: false,
    partyName: postedPartyNames("RECEIPT"),
    subLedger: ledgerName("account_ledger_id"),
    entryType: "'Cr'",
    partyFilter: postedPartyFilter("RECEIPT"),
  },
  PAYMENT: {
    table: "payments",
    dateColumn: "payment_date",
    amountColumn: "total_amount",
    hasStatus: false,
    partyName: postedPartyNames("PAYMENT"),
    subLedger: ledgerName("account_ledger_id"),
    entryType: "'Dr'",
    partyFilter: postedPartyFilter("PAYMENT"),
  },
  JOURNAL: {
    table: "journal_master",
    dateColumn: "journal_date",
    amountColumn: "total_debit",
    hasStatus: true,
    partyName: journalNames("Dr"),
    subLedger: journalNames("Cr"),
    entryType: "'Dr'",
    partyFilter: `EXISTS (
      SELECT 1 FROM journal_entries e
      WHERE e.journal_id = v.id AND e.ledger_id = ?
    )`,
  },
  CONTRA: {
    table: "contra_master",
    dateColumn: "contra_date",
    amountColumn: "total_amount",
    hasStatus: true,
    partyName: `(
      SELECT GROUP_CONCAT(DISTINCT l.ledger_name SEPARATOR ', ')
      FROM contra_entries e
      JOIN ledgers l ON l.id = e.ledger_id
      WHERE e.contra_id = v.id
    )`,
    subLedger: ledgerName("account_ledger_id"),
    entryType: `(
      SELECT GROUP_CONCAT(DISTINCT e.entry_type)
      FROM contra_entries e
      WHERE e.contra_id = v.id
    )`,
    partyFilter: `(
      v.account_ledger_id = ?
      OR EXISTS (
        SELECT 1 FROM contra_entries e
        WHERE e.contra_id = v.id AND e.ledger_id = ?
      )
    )`,
  },
};

exports.getPartyTransactionReport = async ({
  transaction_type,
  employee_id,
  ledger_id,
  voucher_no,
  bill_id,
  from_date,
  to_date,
  page = 1,
  limit = 20,
}) => {
  const config = VOUCHER_CONFIG[transaction_type];

  if (!config) {
    return {
      rows: [],
      totalRecords: 0,
      grandTotal: 0,
      currentPage: Number(page),
      totalPages: 0,
    };
  }

  const offset = (page - 1) * limit;

  // Hide vouchers cancelled from this report (is_cancelled in ledger_transactions)
  let where = `
    WHERE EXISTS (
      SELECT 1
      FROM ledger_transactions lt
      WHERE lt.transaction_type = ?
        AND lt.reference_id = v.id
        AND lt.is_cancelled = 0
    )
  `;
  const params = [transaction_type];

  if (config.hasStatus) {
    where += ` AND v.status = 'ACTIVE' `;
  }

  if (ledger_id) {
    where += ` AND ${config.partyFilter} `;
    const placeholders = config.partyFilter.match(/\?/g).length;
    params.push(...Array(placeholders).fill(ledger_id));
  }

  if (voucher_no) {
    where += ` AND v.voucher_no LIKE ? `;
    params.push(`%${voucher_no}%`);
  }

  if (from_date) {
    where += ` AND v.${config.dateColumn} >= ? `;
    params.push(from_date);
  }

  if (to_date) {
    where += ` AND v.${config.dateColumn} <= ? `;
    params.push(to_date);
  }

  if (employee_id) {
    where += ` AND v.employee_under_id = ? `;
    params.push(employee_id);
  }

  if (bill_id) {
    if (config.billTable) {
      where += `
        AND EXISTS (
          SELECT 1
          FROM ${config.billTable} b
          WHERE b.${config.billKey} = v.id AND b.id = ?
        )
      `;
      params.push(bill_id);
    } else {
      // Bill filter is only linked for Sales and Purchase
      where += ` AND 1 = 0 `;
    }
  }

  const [summaryRows] = await db.query(
    `
    SELECT
      COUNT(*) AS total,
      COALESCE(SUM(v.${config.amountColumn}), 0) AS grandTotal
    FROM ${config.table} v
    ${where}
    `,
    params,
  );

  const totalRecords = Number(summaryRows[0]?.total || 0);
  const grandTotal = Number(summaryRows[0]?.grandTotal || 0);

  // Bill reference columns (Sales and Purchase only).
  // Subqueries are used so that one voucher always stays one row.
  const billColumn = (expression) =>
    config.billTable
      ? `(SELECT ${expression} FROM ${config.billTable} b WHERE b.${config.billKey} = v.id)`
      : "NULL";

  const billUsed = config.billTable
    ? `CASE WHEN COALESCE(${billColumn("SUM(b.pending_amount)")}, 0) = 0 THEN 'Yes' ELSE 'No' END`
    : "'-'";

  const [rows] = await db.query(
    `
    SELECT
      v.id,
      v.id AS reference_id,
      DATE_FORMAT(v.${config.dateColumn}, '%Y-%m-%d') AS bill_date,
      ${config.partyName} AS ledger_name,
      u.name AS employee_name,
      ? AS transaction_type,
      v.voucher_no,
      v.${config.amountColumn} AS bill_amount,
      ${config.entryType} AS entry_type,
      ${billColumn("GROUP_CONCAT(DISTINCT b.reference_type)")} AS reference_type,
      COALESCE(${billColumn("SUM(b.pending_amount)")}, 0) AS bill_due_amount,
      ${billColumn("GROUP_CONCAT(DISTINCT b.reference_no)")} AS reference_no,
      ${billUsed} AS bill_used,
      ${config.subLedger} AS sub_ledger
    FROM ${config.table} v
    LEFT JOIN users u
      ON u.id = v.employee_under_id
    ${where}
    ORDER BY
      v.${config.dateColumn} DESC,
      v.id DESC
    LIMIT ?
    OFFSET ?
    `,
    [transaction_type, ...params, Number(limit), Number(offset)],
  );

  return {
    rows,
    totalRecords,
    grandTotal,
    currentPage: Number(page),
    totalPages: Math.ceil(totalRecords / limit),
  };
};

exports.deleteTransaction = async ( connection, transactionType, referenceId, userId) => {

  const [rows] = await connection.query(
    `
    SELECT id
    FROM ledger_transactions
    WHERE transaction_type = ?
      AND reference_id = ?
      AND is_cancelled = 0
    LIMIT 1
    `,
    [transactionType, referenceId]
  );

  if (!rows.length) {
    throw new Error("Transaction not found or already cancelled");
  }

  await connection.query(
    `
    UPDATE ledger_transactions
    SET
      is_cancelled = 1,
      cancelled_at = NOW(),
      cancelled_by = ?
    WHERE
      transaction_type = ?
      AND reference_id = ?
    `,
    [userId, transactionType, referenceId]
  );

  return true;
};
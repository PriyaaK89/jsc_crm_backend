const db = require("../config/db");
const VC = require("../utils/voucherCancel"); // NEW (Dec 2026)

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

// NEW (1 Jan 2027, Package 10): Type of Ref / Bill Used for EVERY voucher type.
// Before, only Sales / Purchase read a bill table; every other type showed blank / "-".
//   Sales / Purchase (they create the bill): Type of Ref = the bill row's type (NEW REF ...);
//     Bill Used = Yes (nothing pending) / Partly (some of it adjusted) / No (nothing adjusted),
//     "-" when the party is not bill-by-bill (no bill row).
//   Receipt / Payment / Credit Note / Debit Note / Journal (they settle bills): Type of Ref = the
//     types of their bill-wise rows (AGST REF, ON ACCOUNT, ADVANCE, NEW REF);
//     Bill Used = the bill numbers they were adjusted against (Agst Ref rows), "No" when none.
//   Contra has no bill-wise details: "-".
const ADJUSTS = {
  RECEIPT: { table: "receipt_bill_references", key: "receipt_id", bill: "sales_bill_reference_id", bills: "sales_bill_references" },
  PAYMENT: { table: "payment_bill_references", key: "payment_id", bill: "purchase_bill_reference_id", bills: "purchase_bill_references" },
  CREDIT_NOTE: { table: "credit_note_bill_references", key: "credit_note_id", bill: "sales_bill_reference_id", bills: "sales_bill_references" },
  DEBIT_NOTE: { table: "debit_note_bill_references", key: "debit_note_id", bill: "purchase_bill_reference_id", bills: "purchase_bill_references" },
};
// the row's type; credit / debit note rows without a reference_type column (or an empty one):
// with a bill -> AGST REF, without -> ON ACCOUNT
const rowTypeSql = (a, hasType) => {
  const fallback = `CASE WHEN a.${a.bill} IS NOT NULL THEN 'AGST REF' ELSE 'ON ACCOUNT' END`;
  return hasType ? `COALESCE(NULLIF(TRIM(a.reference_type), ''), ${fallback})` : fallback;
};
const adjustRefType = (a, hasType) => `COALESCE((
  SELECT GROUP_CONCAT(DISTINCT ${rowTypeSql(a, hasType)} SEPARATOR ', ')
  FROM ${a.table} a WHERE a.${a.key} = v.id
), '-')`;
const adjustBillUsed = (a) => `COALESCE((
  SELECT GROUP_CONCAT(DISTINCT COALESCE(NULLIF(bb.reference_no, ''), CONCAT('#', bb.id)) SEPARATOR ', ')
  FROM ${a.table} a JOIN ${a.bills} bb ON bb.id = a.${a.bill}
  WHERE a.${a.key} = v.id
), 'No')`;
const journalRefType = `COALESCE((
  SELECT GROUP_CONCAT(DISTINCT COALESCE(NULLIF(TRIM(jb.reference_type), ''), 'AGST REF') SEPARATOR ', ')
  FROM journal_bill_references jb JOIN journal_entries je ON je.id = jb.journal_entry_id
  WHERE je.journal_id = v.id
), '-')`;
const journalBillUsed = `COALESCE((
  SELECT GROUP_CONCAT(DISTINCT jb.reference_no SEPARATOR ', ')
  FROM journal_bill_references jb JOIN journal_entries je ON je.id = jb.journal_entry_id
  WHERE je.journal_id = v.id
    AND UPPER(COALESCE(NULLIF(TRIM(jb.reference_type), ''), 'AGST REF')) IN ('AGST REF', 'AGAINST REF')
    AND COALESCE(jb.reference_no, '') <> ''
), 'No')`;

// which optional tables / columns this database has (checked once per report call)
const probe = async (sql) => {
  try {
    await db.query(sql);
    return true;
  } catch (e) {
    return false;
  }
};
const detectBillSchema = async () => {
  const s = { tables: {}, typeCol: {} };
  for (const [type, a] of Object.entries(ADJUSTS)) {
    s.tables[type] = await probe(`SELECT ${a.key}, ${a.bill} FROM ${a.table} WHERE 1 = 0`);
    s.typeCol[type] = s.tables[type] && (await probe(`SELECT reference_type FROM ${a.table} WHERE 1 = 0`));
  }
  s.tables.JOURNAL = await probe("SELECT jb.reference_type, jb.reference_no FROM journal_bill_references jb JOIN journal_entries je ON je.id = jb.journal_entry_id WHERE 1 = 0");
  return s;
};

// { refType, billUsed } SQL of one voucher type, or null = the previous columns (Sales / Purchase read
// their own bill table below)
const refColumns = (type, schema) => {
  if (ADJUSTS[type]) {
    if (!schema.tables[type]) return { refType: "'-'", billUsed: "'-'" };
    return { refType: adjustRefType(ADJUSTS[type], schema.typeCol[type]), billUsed: adjustBillUsed(ADJUSTS[type]) };
  }
  if (type === "JOURNAL") return schema.tables.JOURNAL ? { refType: journalRefType, billUsed: journalBillUsed } : { refType: "'-'", billUsed: "'-'" };
  if (type === "CONTRA") return { refType: "'-'", billUsed: "'-'" };
  return null;
};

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

// WHERE clause and params for one voucher type
// NEW (Dec 2026): "this row is a cancelled voucher" (ledger flag, or its own status)
const cancelledExpr = (type, config) =>
  `(${VC.cancelled(type, "v.id")}${config.hasStatus ? " OR v.status = 'CANCELLED'" : ""})`;

const buildWhere = (type, config, f) => {
  // CHANGED (Dec 2026): voucher_status ACTIVE (default, as before: cancelled vouchers hidden),
  // CANCELLED (only cancelled ones) or ALL (both; cancelled rows are marked)
  const status = f.voucher_status || "ACTIVE";
  let where;
  let params;
  if (status === "ACTIVE") {
    where = `
    WHERE EXISTS (
      SELECT 1
      FROM ledger_transactions lt
      WHERE lt.transaction_type = ?
        AND lt.reference_id = v.id
        AND lt.is_cancelled = 0
    )
  `;
    params = [type];
    if (config.hasStatus) {
      where += ` AND v.status = 'ACTIVE' `;
    }
  } else {
    // posted vouchers only (any ledger row), cancelled or not
    where = `
    WHERE EXISTS (
      SELECT 1
      FROM ledger_transactions lt
      WHERE lt.transaction_type = ?
        AND lt.reference_id = v.id
    )
  `;
    params = [type];
    if (status === "CANCELLED") where += ` AND ${cancelledExpr(type, config)} `;
  }

  if (f.ledger_id) {
    where += ` AND ${config.partyFilter} `;
    const count = config.partyFilter.match(/\?/g).length;
    params.push(...Array(count).fill(f.ledger_id));
  }

  if (f.voucher_no) {
    where += ` AND v.voucher_no LIKE ? `;
    params.push(`%${f.voucher_no}%`);
  }

  if (f.from_date) {
    where += ` AND v.${config.dateColumn} >= ? `;
    params.push(f.from_date);
  }

  if (f.to_date) {
    where += ` AND v.${config.dateColumn} <= ? `;
    params.push(f.to_date);
  }

  if (f.employee_id) {
    where += ` AND v.employee_under_id = ? `;
    params.push(f.employee_id);
  }

  if (f.bill_id) {
    if (config.billTable) {
      where += `
        AND EXISTS (
          SELECT 1 FROM ${config.billTable} b
          WHERE b.${config.billKey} = v.id AND b.id = ?
        )
      `;
      params.push(f.bill_id);
    } else {
      // Bill filter is only linked for Sales and Purchase
      where += ` AND 1 = 0 `;
    }
  }

  return { where, params };
};

// Row query for one voucher type (same columns for every type, so UNION works)
const buildSelect = (config, where, type, schema = null) => { // CHANGED (Dec 2026): + type (is_cancelled column); (Package 10) + schema
  const billColumn = (expression) =>
    config.billTable
      ? `(SELECT ${expression} FROM ${config.billTable} b WHERE b.${config.billKey} = v.id)`
      : "NULL";

  // CHANGED (1 Jan 2027, Package 10): Yes / Partly / No, and "-" without a bill row (before: 'Yes' whenever
  // nothing was pending, also for a sale with no bill at all). Previous:
  // const billUsed = config.billTable
  //   ? `CASE WHEN COALESCE(${billColumn("SUM(b.pending_amount)")}, 0) = 0 THEN 'Yes' ELSE 'No' END`
  //   : "'-'";
  const own = config.billTable
    ? {
        refType: `COALESCE(${billColumn("GROUP_CONCAT(DISTINCT b.reference_type)")}, '-')`,
        billUsed: `CASE
          WHEN ${billColumn("COUNT(*)")} = 0 THEN '-'
          WHEN COALESCE(${billColumn("SUM(b.pending_amount)")}, 0) <= 0.001 THEN 'Yes'
          WHEN COALESCE(${billColumn("SUM(b.pending_amount)")}, 0) < COALESCE(${billColumn("SUM(b.bill_amount)")}, 0) - 0.001 THEN 'Partly'
          ELSE 'No' END`,
      }
    : null;
  const raw = own || (schema && refColumns(type, schema)) || { refType: "NULL", billUsed: "'-'" };
  // one collation in every UNION branch (the bill tables may have different collations on live)
  const one = (sql) => `CONVERT(${sql} USING utf8mb4) COLLATE utf8mb4_unicode_ci`;
  const cols = { refType: one(raw.refType), billUsed: one(raw.billUsed) };
  const billUsed = cols.billUsed;

  return `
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
      ${cols.refType} AS reference_type,
      COALESCE(${billColumn("SUM(b.pending_amount)")}, 0) AS bill_due_amount,
      ${billColumn("GROUP_CONCAT(DISTINCT b.reference_no)")} AS reference_no,
      ${billUsed} AS bill_used,
      ${config.subLedger} AS sub_ledger,
      CASE WHEN ${cancelledExpr(type, config)} THEN 1 ELSE 0 END AS is_cancelled
    FROM ${config.table} v
    LEFT JOIN users u
      ON u.id = v.employee_under_id
    ${where}
  `;
};

exports.getPartyTransactionReport = async ({
  transaction_type,
  page = 1,
  limit = 20,
  ...filters
}) => {
  const types =
    transaction_type === "ALL"
      ? Object.keys(VOUCHER_CONFIG)
      : VOUCHER_CONFIG[transaction_type]
        ? [transaction_type]
        : [];

  if (!types.length) {
    return {
      rows: [],
      totalRecords: 0,
      grandTotal: 0,
      currentPage: Number(page),
      totalPages: 0,
    };
  }

  const parts = types.map((type) => {
    const config = VOUCHER_CONFIG[type];
    return { type, config, ...buildWhere(type, config, filters) };
  });

  // CHANGED (Dec 2026): the grand total never adds cancelled vouchers (they are shown, not counted)
  const summaries = await Promise.all(
    parts.map(async ({ type, config, where, params }) => {
      const [result] = await db.query(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN ${cancelledExpr(type, config)} THEN 0 ELSE v.${config.amountColumn} END), 0) AS grandTotal
         FROM ${config.table} v
         ${where}`,
        params,
      );
      return result[0];
    }),
  );

  const totalRecords = summaries.reduce((sum, s) => sum + Number(s.total || 0), 0);
  const grandTotal = summaries.reduce((sum, s) => sum + Number(s.grandTotal || 0), 0);

  // Sorting and pagination apply to the combined result
  const schema = await detectBillSchema(); // NEW (Package 10): Type of Ref / Bill Used of every type
  const [rows] = await db.query(
    `${parts.map((p) => buildSelect(p.config, p.where, p.type, schema)).join(" UNION ALL ")}
     ORDER BY bill_date DESC, id DESC, transaction_type
     LIMIT ? OFFSET ?`,
    [
      ...parts.flatMap((p) => [p.type, ...p.params]),
      Number(limit),
      Number((page - 1) * limit),
    ],
  );

  // NEW (Dec 2026): reason / by / when of the cancelled rows (history table of sql/DV1; missing -> none)
  const cancelledRows = rows.filter((r) => Number(r.is_cancelled) === 1);
  if (cancelledRows.length) {
    const keys = new Map();
    try {
      const [info] = await db.query(
        `SELECT vc.voucher_type, vc.voucher_id, vc.reason, vc.cancelled_at, u.name AS cancelled_by_name
           FROM voucher_cancellations vc LEFT JOIN users u ON u.id = vc.cancelled_by
          WHERE ${cancelledRows.map(() => "(vc.voucher_type = ? AND vc.voucher_id = ?)").join(" OR ")}
          ORDER BY vc.id ASC`, // CHANGED (29 Dec 2026): newest row wins (a voucher can be cancelled again after a reactivation)
        cancelledRows.flatMap((r) => [r.transaction_type, r.id]),
      );
      info.forEach((x) => keys.set(`${x.voucher_type}:${x.voucher_id}`, x));
    } catch (e) {
      if (!(e && (e.code === "ER_NO_SUCH_TABLE" || /no such table/i.test(e.message || "")))) throw e;
    }
    rows.forEach((r) => {
      r.is_cancelled = Number(r.is_cancelled) === 1;
      if (!r.is_cancelled) return;
      const x = keys.get(`${r.transaction_type}:${r.id}`);
      r.cancel_reason = x ? x.reason : null;
      r.cancelled_at = x ? x.cancelled_at : null;
      r.cancelled_by_name = x ? x.cancelled_by_name : null;
    });
  } else {
    rows.forEach((r) => { r.is_cancelled = false; });
  }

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
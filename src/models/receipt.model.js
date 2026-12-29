const db = require("../config/db");
const VC = require("../utils/voucherCancel"); // NEW (Dec 2026): cancelled vouchers

exports.createReceipt = async (connection, receiptData) => {
  const { voucher_type_id, voucher_no, receipt_date, account_ledger_id, employee_under_id,
    total_amount, narration, attachment, created_by, } = receiptData;

  const [result] = await connection.query(
    ` INSERT INTO receipts (
            voucher_type_id, voucher_no, receipt_date,
            account_ledger_id, employee_under_id,
            total_amount,
            narration, attachment, created_by
        )
        VALUES ( ?,?,?,?,?,?,?,?,? ) `,
    [
      voucher_type_id,
      voucher_no,
      receipt_date,
      account_ledger_id,
      employee_under_id || null,
      total_amount,
      narration,
      attachment,
      created_by,
    ],
  );

  return result.insertId;
};

exports.insertReceiptEntry = async (connection, receiptId, entry) => {
  const [result] = await connection.query(
    ` INSERT INTO receipt_entries (
            receipt_id,
            ledger_id,
            amount,
            transaction_type,
            transaction_no,
            bank_name,
            entry_type,
            remarks )
        VALUES ( ?,?,?,?,?,?,?,? ) `,
    [
      receiptId,
      entry.ledger_id,
      entry.amount,

      entry.transaction_type,
      entry.transaction_no || null,
      entry.bank_name || null,

      "Cr",
      entry.remarks || null,
    ],
  );

  return result.insertId;
};

exports.insertReceiptBillReference = async (connection, receiptId, receiptEntryId, customerLedgerId, bill,) => {
  await connection.query(
    ` INSERT INTO receipt_bill_references (
            receipt_id,
            receipt_entry_id,
            customer_ledger_id,
            sales_bill_reference_id,

            reference_type,
            reference_no,
            reference_amount,

            due_date,
            dr_cr
        )
        VALUES ( ?,?,?,?,?,?,?,?,? ) `,
    [
      receiptId,
      receiptEntryId,
      customerLedgerId,
      bill.sales_bill_reference_id || null,

      bill.reference_type,
      bill.reference_no || null,
      bill.reference_amount,

      bill.due_date || null,
      bill.dr_cr || "Cr",
    ],
  );
};

exports.updateSalesBillPendingAmount = async (connection, salesBillReferenceId, receivedAmount,) => {
  await connection.query(
    ` UPDATE sales_bill_references
        SET
            pending_amount = pending_amount - ?,

            status =
                CASE
                    WHEN pending_amount - ? <= 0
                    THEN 'RECEIVED'
                    WHEN pending_amount - ? < bill_amount
                    THEN 'PARTIAL'
                    ELSE 'PENDING'
                END

        WHERE id = ? `,
    [receivedAmount, receivedAmount, receivedAmount, salesBillReferenceId],
  );
};

exports.getPendingBills = async (ledgerId) => {
  // 1) Bill-wise pending bills — now with voucher_no from sales
  const [rows] = await db.query(
    ` SELECT
            sbr.id, sbr.reference_no, sbr.reference_type,
            sbr.bill_amount, sbr.pending_amount,
            sbr.due_date,
            s.voucher_no,
            s.sales_date AS bill_date

        FROM sales_bill_references sbr
        LEFT JOIN sales s ON s.id = sbr.sale_id

        WHERE sbr.ledger_id = ?
        AND sbr.pending_amount > 0

        ORDER BY sbr.due_date ASC `,
    [ledgerId],
  );

  if (rows.length > 0) {
    return { bills: rows, ledger_balance: null };
  }

  // 2) No bill-wise references — surface the ledger's current balance
  //    as context only. The USER still picks the reference_type
  //    (Agst Ref / On Account / Advance) in the modal, same as today.
  const [ledgerRows] = await db.query(
    ` SELECT
            l.id AS ledger_id,
            l.opening_balance,
            l.balance_type,
            COALESCE(SUM(
              CASE WHEN lt.entry_type = 'Dr' THEN lt.amount ELSE -lt.amount END
            ), 0) AS net_transactions
        FROM ledgers l
        LEFT JOIN ledger_transactions lt ON lt.ledger_id = l.id AND lt.is_cancelled = 0 -- CHANGED (Dec 2026): cancelled entries never count
        WHERE l.id = ?
        GROUP BY l.id, l.opening_balance, l.balance_type `,
    [ledgerId],
  );

  if (!ledgerRows.length) {
    return { bills: [], ledger_balance: null };
  }

  const ledger = ledgerRows[0];
  const openingBalance = Number(ledger.opening_balance || 0);
  const signedOpening = ledger.balance_type === "Cr" ? openingBalance : -openingBalance;
  const currentBalance = signedOpening + Number(ledger.net_transactions || 0);

  return {
    bills: [],
    ledger_balance:
      currentBalance !== 0
        ? {
            amount: Math.abs(currentBalance),
            balance_type: currentBalance >= 0 ? "Cr" : "Dr",
          }
        : null,
  };
};

// exports.getPendingBills = async (ledgerId) => {
//   const [rows] = await db.query(
//     ` SELECT
//             id, reference_no, reference_type,
//             bill_amount, pending_amount,
//             due_date

//         FROM sales_bill_references
//         WHERE ledger_id = ?
//         AND pending_amount > 0
//         ORDER BY due_date ASC `,
//     [ledgerId],
//   );

//   return rows;
// };

exports.getReceiptInvoice = async (receiptId) => {
  // Receipt Master

  const [receiptRows] = await db.query(
    ` SELECT
        r.*,
        accountLedger.ledger_name AS account_ledger_name,
        accountLedger.gst_no AS account_gst_no,
        employee.name AS employee_under_name,
        creator.name AS created_by_name

    FROM receipts r
    LEFT JOIN ledgers accountLedger ON accountLedger.id = r.account_ledger_id
    LEFT JOIN users employee ON employee.id = r.employee_under_id
    LEFT JOIN users creator ON creator.id = r.created_by

    WHERE r.id = ?
    `,
    [receiptId],
  );

  if (!receiptRows.length) {
    return null;
  }

  const receipt = receiptRows[0];

  // Receipt Entries

  const [entries] = await db.query(
    ` SELECT re.*,

        l.ledger_name,
        l.gst_no

    FROM receipt_entries re
    LEFT JOIN ledgers l ON l.id = re.ledger_id
    WHERE re.receipt_id = ?
    ORDER BY re.id ASC `,
    [receiptId],
  );

  // Bill References

  const [billReferences] = await db.query(
    ` SELECT
        rb.*,
        sbr.bill_amount,
        sbr.pending_amount

    FROM receipt_bill_references rb

    LEFT JOIN sales_bill_references sbr
        ON sbr.id = rb.sales_bill_reference_id

    WHERE rb.receipt_id = ?
    ORDER BY rb.id ASC
    `,
    [receiptId],
  );

  return { receipt, entries, billReferences, };
};

const getPendingSalesBills = async (connection, ledgerId) => {
  const [rows] = await connection.query(
    `
    SELECT
      id,
      reference_no,
      reference_type,
      bill_amount,
      pending_amount,
      due_date
    FROM sales_bill_references
    WHERE ledger_id = ?
      AND pending_amount > 0
    ORDER BY
      CASE WHEN due_date IS NULL THEN 1 ELSE 0 END,
      due_date ASC,
      id ASC
    FOR UPDATE
    `,
    [ledgerId]
  );

  return rows;
};

// const applyAmountToSalesBill = async (connection, salesBillReferenceId, amount) => {
//   await connection.query(
//     `
//     UPDATE sales_bill_references
//     SET
//       pending_amount = GREATEST(pending_amount - ?, 0),
//       status = CASE
//         WHEN pending_amount - ? <= 0 THEN 'RECEIVED'
//         WHEN pending_amount - ? < bill_amount THEN 'PARTIAL'
//         ELSE 'PENDING'
//       END
//     WHERE id = ?
//     `,
//     [amount, amount, amount, salesBillReferenceId]
//   );
// };

const applyAmountToSalesBill = async (connection, salesBillReferenceId, amount) => {
  await connection.query(
    `
    UPDATE sales_bill_references
    SET
      pending_amount = GREATEST(pending_amount - ?, 0),
      status = CASE
        WHEN pending_amount <= 0 THEN 'RECEIVED'
        WHEN pending_amount < bill_amount THEN 'PARTIAL'
        ELSE 'PENDING'
      END
    WHERE id = ?
    `,
    [amount, salesBillReferenceId]
  );
};

exports.allocateReceiptAgainstSelectedBills = async (
  connection,
  {
    receiptId,
    receiptEntryId,
    customerLedgerId,
    billReferences,
  }
) => {
  if (!Array.isArray(billReferences) || billReferences.length === 0) {
    return [];
  }

  const ids = billReferences
    .map((b) => Number(b.sales_bill_reference_id))
    .filter(Boolean);

  if (ids.length === 0) {
    return [];
  }

  const [dbBills] = await connection.query(
    ` SELECT id, reference_no, pending_amount, due_date
    FROM sales_bill_references
    WHERE ledger_id = ? AND id IN (${ids.map(() => "?").join(",")})
    FOR UPDATE `,
    [customerLedgerId, ...ids]
  );

  const billMap = new Map(dbBills.map((b) => [Number(b.id), b]));
  const allocations = [];

  for (const inputBill of billReferences) {
    const billId = Number(inputBill.sales_bill_reference_id);
    const dbBill = billMap.get(billId);

    if (!dbBill) {
      throw new Error(`Sales bill not found: ${billId}`);
    }

    // const requested = Number(inputBill.reference_amount || 0);
    // const pending = Number(dbBill.pending_amount || 0);
    // const applied = Math.min(requested, pending);

    // if (applied <= 0) continue;
    const requested = Number(inputBill.reference_amount || 0);
const pending = Number(dbBill.pending_amount || 0);

if (requested > pending) {
  throw new Error(
    `Allocated amount exceeds pending amount for bill ${dbBill.reference_no}`
  );
}

if (requested <= 0) continue;

    await connection.query(
      `
      INSERT INTO receipt_bill_references (
        receipt_id, receipt_entry_id, customer_ledger_id,
        sales_bill_reference_id, reference_type, reference_no,
        reference_amount, due_date, dr_cr
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        receiptId,
        receiptEntryId,
        customerLedgerId,
        dbBill.id,
        "AGST REF",
        dbBill.reference_no,
        // applied,
        requested,
        dbBill.due_date || null,
        "Cr",
      ]
    );

    await applyAmountToSalesBill(connection, dbBill.id, requested);
    allocations.push({
      bill_id: dbBill.id,
      applied_amount: requested,
    });
  }

  return allocations;
};

// ───────────── Employee receipt history ─────────────

// Filter on receipt_date (the voucher date).
const getReceiptDateCondition = (filter) => {
  switch (filter) {
    case "today":
      return `AND r.receipt_date = CURDATE()`;
    case "month":
      return `AND r.receipt_date >= DATE_FORMAT(CURDATE(), '%Y-%m-01')
              AND r.receipt_date < DATE_FORMAT(CURDATE(), '%Y-%m-01') + INTERVAL 1 MONTH`;
    case "all":
      return ``;
    case "week":
    default:
      // Monday of this week up to today
      return `AND r.receipt_date >= CURDATE() - INTERVAL WEEKDAY(CURDATE()) DAY
              AND r.receipt_date <= CURDATE()`;
  }
};

// Top 3 cards: always the current month, independent of the tab
exports.getEmployeeReceiptStats = async (employeeId) => {
  const [rows] = await db.query(
    `
    SELECT
      COUNT(*) AS total_receipts,
      COALESCE(SUM(r.total_amount), 0) AS total_amount,
      COALESCE(SUM(CASE WHEN r.receipt_date = CURDATE() THEN r.total_amount ELSE 0 END), 0) AS today_amount
    FROM receipts r
    WHERE r.created_by = ?
      AND r.receipt_date >= DATE_FORMAT(CURDATE(), '%Y-%m-01')
      AND r.receipt_date < DATE_FORMAT(CURDATE(), '%Y-%m-01') + INTERVAL 1 MONTH
      AND ${VC.active("RECEIPT", "r.id")}
    `, // CHANGED (Dec 2026): cancelled receipts are not counted in the cards
    [employeeId]
  );
  return rows[0];
};

// Receipt list with tab filter + pagination
// CHANGED — optional custom range { from, to } (YYYY-MM-DD, inclusive) on receipt_date;
// when given it replaces the today / week / month / all filter.
exports.getEmployeeReceiptHistory = async (employeeId, filter, limit, offset, range = null) => {
  const dateCondition = range
    ? `AND r.receipt_date >= ? AND r.receipt_date <= ?`
    : getReceiptDateCondition(filter);
  const dateParams = range ? [range.from, range.to] : [];

  const [receipts] = await db.query(
    `
    SELECT
      r.id,
      r.voucher_no,
      DATE_FORMAT(r.receipt_date, '%Y-%m-%d') AS receipt_date,
      r.total_amount,
      r.narration,
      accountLedger.ledger_name AS account_name,
      CASE WHEN ${VC.cancelled("RECEIPT", "r.id")} THEN 1 ELSE 0 END AS is_cancelled
    FROM receipts r
    LEFT JOIN ledgers accountLedger ON accountLedger.id = r.account_ledger_id
    WHERE r.created_by = ?
      ${dateCondition}
    ORDER BY r.receipt_date DESC, r.id DESC
    LIMIT ? OFFSET ?
    `,
    [employeeId, ...dateParams, limit, offset]
  );

  const [[{ total }]] = await db.query(
    `SELECT COUNT(*) AS total
     FROM receipts r
     WHERE r.created_by = ? ${dateCondition}`,
    [employeeId, ...dateParams]
  );

  // party names + payment mode come from the receipt entries
  const entriesByReceipt = {};
  if (receipts.length) {
    const receiptIds = receipts.map((r) => r.id);
    const [entries] = await db.query(
      `
      SELECT
        re.receipt_id,
        re.transaction_type,
        l.ledger_name
      FROM receipt_entries re
      LEFT JOIN ledgers l ON l.id = re.ledger_id
      WHERE re.receipt_id IN (?)
      ORDER BY re.id ASC
      `,
      [receiptIds]
    );
    entries.forEach((e) => {
      if (!entriesByReceipt[e.receipt_id]) entriesByReceipt[e.receipt_id] = [];
      entriesByReceipt[e.receipt_id].push(e);
    });
  }

  const rows = receipts.map((r) => {
    const entries = entriesByReceipt[r.id] || [];
    const names = [...new Set(entries.map((e) => e.ledger_name).filter(Boolean))];

    let partyName = names[0] || "-";
    if (names.length > 1) partyName = `${names[0]} +${names.length - 1} more`;

    return {
      id: r.id,
      voucher_no: r.voucher_no,
      receipt_date: r.receipt_date,
      total_amount: Number(r.total_amount || 0),
      narration: r.narration || "",
      account_name: r.account_name || "",
      party_name: partyName,
      payment_mode: entries[0]?.transaction_type || "",
      entries_count: entries.length,
      is_cancelled: Number(r.is_cancelled) === 1, // NEW (Dec 2026): shown as Cancelled in the APK
    };
  });

  return { rows, total };
};

// exports.allocateReceiptAgainstBills = async (
//   connection,
//   {
//     receiptId,
//     receiptEntryId,
//     customerLedgerId,
//     receiptAmount,
//   }
// ) => {
//   let remaining = Number(receiptAmount || 0);
//   const allocations = [];

//   if (remaining <= 0) {
//     return { allocations, unallocatedAmount: 0 };
//   }

//   const bills = await getPendingSalesBills(connection, customerLedgerId);

//   for (const bill of bills) {
//     if (remaining <= 0) break;

//     const billPending = Number(bill.pending_amount || 0);
//     if (billPending <= 0) continue;

//     const appliedAmount = Math.min(remaining, billPending);

//     await connection.query(
//       `
//       INSERT INTO receipt_bill_references (
//         receipt_id,
//         receipt_entry_id,
//         customer_ledger_id,
//         sales_bill_reference_id,
//         reference_type,
//         reference_no,
//         reference_amount,
//         due_date,
//         dr_cr
//       )
//       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
//       `,
//       [
//         receiptId,
//         receiptEntryId,
//         customerLedgerId,
//         bill.id,
//         "AGAINST REF",
//         bill.reference_no,
//         appliedAmount,
//         bill.due_date || null,
//         "Cr",
//       ]
//     );

//     await applyAmountToSalesBill(connection, bill.id, appliedAmount);

//     allocations.push({
//       sales_bill_reference_id: bill.id,
//       reference_no: bill.reference_no,
//       applied_amount: appliedAmount,
//     });

//     remaining -= appliedAmount;
//   }

//   return {
//     allocations,
//     unallocatedAmount: remaining,
//   };
// };
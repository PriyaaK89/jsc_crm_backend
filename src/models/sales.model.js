const db = require("../config/db");
const VC = require("../utils/voucherCancel"); // NEW (Dec 2026)
const {getCurrentLedgerBalance} = require("../models/ledger.model")

exports.getSalesLedgerDropdown = async () => {
  const [rows] = await db.query(`
        SELECT
            l.id,
            l.ledger_name
        FROM ledgers l
        INNER JOIN account_groups ag
            ON ag.id = l.group_id
        WHERE ag.group_name = 'Sales Account'
        ORDER BY l.ledger_name ASC
    `);

  return rows;
};

exports.getCustomerDropdown = async () => {
  const [rows] = await db.query(`
        SELECT
            l.id,
            l.ledger_name
        FROM ledgers l
        INNER JOIN account_groups ag
            ON ag.id = l.group_id
        WHERE ag.group_name = 'Sundry Debtors'
        ORDER BY l.ledger_name ASC
    `);

  return rows;
};

exports.createSales = async (connection, salesData) => {
  const {
    voucher_type_id, voucher_no, sales_date, reference_no,
    customer_ledger_id, sales_ledger_id,
    assign_employee_id, employee_under_id,
    is_consignee,

    dealer_name, proprietor_name, consignee_contact_no, consignee_address, consignee_gstn_no,

    dispatch_doc_no, transport_name, destination, bill_t_no, vehicle_no,
    
    transport_freight, local_freight, load_freight, unload_freight,
    eway_number, transporter_gst, delivery_place,
    is_supercash_sale,
    subtotal, igst_total, cgst_total, sgst_total, tax_total, total_amount,
    tax_mode,
    dispatch_doc_image, bill_t_image,
    narration, created_by,
  } = salesData;
    const sanitized_assign_employee_id = assign_employee_id || null;
  const sanitized_employee_under_id  = employee_under_id  || null;

  const [result] = await connection.query(
    `
        INSERT INTO sales (

            voucher_type_id,
            voucher_no,
            sales_date,
            reference_no,

            customer_ledger_id,
            sales_ledger_id,

            assign_employee_id,
            employee_under_id,

            is_consignee,

            dealer_name,
            proprietor_name,
            consignee_contact_no,
            consignee_address,
            consignee_gstn_no,

            dispatch_doc_no,
            transport_name,
            destination,

            bill_t_no,
            vehicle_no,

            transport_freight,
            local_freight,
            load_freight,
            unload_freight,

            eway_number,
            transporter_gst,
            delivery_place,

            is_supercash_sale,

            subtotal,
            igst_total,
            cgst_total,
            sgst_total,
            tax_total,
            total_amount,
            tax_mode,

            dispatch_doc_image,
            bill_t_image,

            narration,
            created_by

        )
        VALUES (
            ?,?,?,?,
            ?,?, ?,?,?,
            ?,?,?,?,?,
            ?,?,?,?,?,
            ?,?,?,?,
            ?,?,?,?,
            ?,?,?,?,?,?,
            ?,?,?,?,? ) `,
    [
      voucher_type_id, voucher_no, sales_date, reference_no,
      customer_ledger_id, sales_ledger_id,
      // assign_employee_id, employee_under_id,
       sanitized_assign_employee_id,  // ← use sanitized
      sanitized_employee_under_id, 
      is_consignee,
      dealer_name, proprietor_name, consignee_contact_no, consignee_address, consignee_gstn_no,
      dispatch_doc_no, transport_name, destination,

      bill_t_no, vehicle_no,
      transport_freight, local_freight, load_freight, unload_freight,
      eway_number, transporter_gst, delivery_place,
      is_supercash_sale,
      subtotal, igst_total, cgst_total, sgst_total, tax_total, total_amount,
      tax_mode, dispatch_doc_image, bill_t_image,
      narration, created_by,
    ],
  );

  return result.insertId;
};

exports.insertSalesItem = async (connection, item, saleId) => {
  const [result] = await connection.query(
    `
        INSERT INTO sales_items (

            sale_id, stock_item_id, godown_id, batch_no,
            available_qty, billed_qty,
            rate, supercash_rate,
            unit_id, alt_unit_id, alt_unit_qty,
            bulk_unit_id, bulk_unit_value, calculated_alt_unit,

            amount,
            igst_percent, igst_amount,
            cgst_percent, cgst_amount,
            sgst_percent, sgst_amount,
            total_amount

        )
        VALUES (
            ?,?,?,?, ?,?, ?,?, ?,?,?, ?, ?,?, ?,?, ?,?, ?,?,?,?
        ) `,
    [
      saleId,
      item.stock_item_id,
      item.godown_id,
      item.batch_no,

      item.available_qty,
      item.billed_qty,

      item.rate,
      item.supercash_rate || 0,

      item.unit_id,
      item.alt_unit_id,
      item.alt_unit_qty,
      item.bulk_unit_id,
      item.bulk_unit_value,
      item.calculated_alt_unit,

      item.amount,

      item.igst_percent,
      item.igst_amount,

      item.cgst_percent,
      item.cgst_amount,

      item.sgst_percent,
      item.sgst_amount,

      item.total_amount,
    ],
  );

  return result.insertId;
};

exports.insertSalesStockTransaction = async ( connection, item, saleId, salesDate, createdBy, ) => {
  await connection.query(
    ` INSERT INTO stock_transactions ( transaction_type, reference_type, reference_id, transaction_date, stock_item_id, godown_id, batch_no, unit_id, qty_in, qty_out, rate, amount, created_by )
        VALUES (
            'SALE',
            'SALES', ?, ?,
            ?,?, ?, ?, 0, ?, ?, ?, ?
        )
        `,
    [
      saleId,
      salesDate,
      item.stock_item_id,
      item.godown_id,
      item.batch_no,
      item.unit_id,
      item.billed_qty,
      item.rate,
      item.total_amount,
      createdBy,
    ],
  );
};

exports.insertSalesBatch = async (connection, item, salesItemId) => {
  await connection.query(
    ` INSERT INTO sales_item_batches ( sales_item_id, stock_item_id, godown_id, batch_no, qty )
        VALUES ( ?,?,?,?,? ) `,
    [ salesItemId, item.stock_item_id, item.godown_id, item.batch_no, item.billed_qty, ],
  );
};

exports.insertLedgerTransaction = async (connection, data) => {
  await connection.query(
    ` INSERT INTO ledger_transactions (
            transaction_type,
            reference_id,
            voucher_no,
            voucher_type_id,
            transaction_date,
            ledger_id,
            entry_type,
            amount,
            remarks,
            created_by
        )
        VALUES ( ?,?,?,?,?,?, ?,?,?,? ) `,
    [
      data.transaction_type,
      data.reference_id,
      data.voucher_no,
      data.voucher_type_id,
      data.transaction_date,
      data.ledger_id,
      data.entry_type,
      data.amount,
      data.remarks,
      data.created_by,
    ],
  );
};
exports.insertSalesBillReference = async ( connection, data) => {

  const [result] = await connection.query(
    ` INSERT INTO sales_bill_references (
      sale_id, ledger_id, reference_type, reference_no,
      reference_amount, bill_amount, pending_amount,  status, due_date )
    VALUES ( ?,?,?,?,?,?,?,?,? ) `,
    [
      data.sale_id,
      data.ledger_id,
      data.reference_type,
      data.reference_no,
      data.reference_amount,
      data.bill_amount,
      data.pending_amount,
      "PENDING",
      data.due_date
    ]);
  return result.insertId;
};

exports.getAvailableStock = async ( connection, stockItemId, godownId, batchNo = null ) => {

    let sql = ` SELECT COALESCE(SUM(qty_in),0) - COALESCE(SUM(qty_out),0)
        AS available_stock
        FROM stock_transactions
        WHERE stock_item_id = ?
        AND godown_id = ?
        AND ${VC.activeStock("stock_transactions")} `; // NEW (Dec 2026): cancelled vouchers' stock does not count

    const params = [ stockItemId, godownId ];

    if (batchNo) {
        sql += `  AND batch_no = ? `;
        params.push(batchNo);
    }

    const [rows] =
    await connection.query(sql, params);
    return rows[0]?.available_stock || 0;
};

exports.insertExtraLedger = async ( connection, data) => {
  await connection.query(
    ` INSERT INTO sales_extra_ledgers ( sale_id, ledger_id, amount, operation, comments )
    VALUES ( ?,?,?,?,? ) `,
    [
      data.sale_id,
      data.ledger_id,
      data.amount,
      data.operation,
      data.comments
    ]
  );
};
exports.getSalesInvoice = async (saleId) => {
  // Sales Header
  const [salesRows] = await db.query(
    ` SELECT
        s.*,
        customer.ledger_name AS customer_name,
        customer.gst_no AS customer_gst,
        customerDetails.contact AS customer_mobile,
        customerDetails.address AS customer_address,
        customerDetails.firm_name,
        customerDetails.customer_name,

        salesLedger.ledger_name AS sales_ledger_name,

        assignUser.name AS assign_employee_name,
        underUser.name AS employee_under_name

    FROM sales s
    LEFT JOIN ledgers customer ON customer.id = s.customer_ledger_id
    LEFT JOIN ledger_other_details customerDetails ON customerDetails.ledger_id = s.customer_ledger_id
    LEFT JOIN ledgers salesLedger ON salesLedger.id = s.sales_ledger_id
    LEFT JOIN users assignUser ON assignUser.id = s.assign_employee_id
    LEFT JOIN users underUser ON underUser.id = s.employee_under_id

    WHERE s.id = ?
    `,
    [saleId]
  );

  if (!salesRows.length) {
    return null;
  }

  const sale = salesRows[0];

  // Sales Items
  const [itemRows] = await db.query(
    ` SELECT
        si.id,
        si.stock_item_id,
        si.batch_no,

        gst.hsn_sac AS hsn_code,

        si.available_qty,
        si.billed_qty,

        si.rate,
        si.supercash_rate,
        si.amount,

        si.igst_percent,
        si.igst_amount,

        si.cgst_percent,
        si.cgst_amount,

        si.sgst_percent,
        si.sgst_amount,

        si.total_amount,

        stock.item_name,

        stock.alternative_unit_value,
        stock.base_unit_value,
        stock.bulk_unit_value,
        stock.bulk_base_value,

        u.symbol AS unit_name,
        au.symbol AS alternative_unit_name,
        bu.symbol AS bulk_unit_name

    FROM sales_items si
    LEFT JOIN stock_items stock ON stock.id = si.stock_item_id
    LEFT JOIN units u ON u.id = si.unit_id
    LEFT JOIN units au ON au.id = stock.alternative_unit_id
    LEFT JOIN units bu ON bu.id = stock.bulk_unit_id
    LEFT JOIN stock_item_gst_details gst ON gst.stock_item_id = stock.id

    WHERE si.sale_id = ?

    ORDER BY si.id ASC
    `,
    [saleId]
  );

  // Calculate Alternative Unit and Bulk Unit
  const items = itemRows.map((item) => {
    const billedQty = Number(item.billed_qty) || 0;
    const baseUnitValue = Number(item.base_unit_value) || 0;
    const bulkBaseValue = Number(item.bulk_base_value) || 0;

    let calculated_alt_unit = null;
    let calculated_bulk_unit = null;

    /*
      Example:
      Base unit = KG
      Alternative unit = PKT
      Bulk unit = BAG

      1 PKT = 4 KG
      1 BAG = 48 KG

      Packets inside 1 BAG:
      48 / 4 = 12 PKT
    */
    if (
      baseUnitValue > 0 &&
      bulkBaseValue > 0 &&
      item.alternative_unit_name
    ) {
      const altQty = bulkBaseValue / baseUnitValue;

      calculated_alt_unit = `${Number(
        altQty.toFixed(2)
      )} ${item.alternative_unit_name}`;
    }

    /*
      Calculate number of bulk units according to ordered quantity.

      Example:
      Ordered quantity = 288 KG
      1 BAG = 48 KG

      288 / 48 = 6 BAG
    */
    if (
      billedQty > 0 &&
      bulkBaseValue > 0 &&
      item.bulk_unit_name
    ) {
      const bulkQty = billedQty / bulkBaseValue;

      calculated_bulk_unit = `${Number(
        bulkQty.toFixed(2)
      )} ${item.bulk_unit_name}`;
    }

    return {
      ...item,
      calculated_alt_unit,
      calculated_bulk_unit,
    };
  });

  // Extra Ledgers
// Extra Ledgers
const [extraLedgers] = await db.query(
  ` SELECT sel.*, l.ledger_name FROM sales_extra_ledgers sel
  LEFT JOIN ledgers l ON l.id = sel.ledger_id
  WHERE sel.sale_id = ? `,
  [saleId]
);

// add signed amount based on operation, so frontend doesn't need to re-derive it
const extraLedgersMapped = extraLedgers.map((el) => ({
  ...el,
  amount: Number(el.amount),
  signed_amount:
    el.operation === "PLUS" ? Number(el.amount) : -Number(el.amount),
}));

// NEW (31 Dec 2026): a sale whose freight / other ledger was POSTED to the ledger but has no
// sales_extra_ledgers row (older entry paths) showed an invoice without it (invoice total lower
// than the party's ledger). Then the lines are taken from the posted entries of this voucher —
// every ledger other than the customer, the Sales A/c and CGST / SGST / IGST. Read only.
let extraLedgersOut = extraLedgersMapped;
let extraLedgersSource = "SALES_EXTRA_LEDGERS";
if (!extraLedgersOut.length) {
  try {
    const posted = await exports.getPostedExtraLedgers(sale);
    if (posted.length) {
      extraLedgersOut = posted;
      extraLedgersSource = "LEDGER_ENTRIES";
    }
  } catch (e) {
    console.error("posted extra ledgers:", e.message); // the invoice still answers as before
  }
}

const extraLedgersNet = extraLedgersOut.reduce(
  (sum, el) => sum + el.signed_amount,
  0
);

// Bill References
const [billReferences] = await db.query(
  ` SELECT * FROM sales_bill_references WHERE sale_id = ? `,
  [saleId]
);

return {
  sale,
  items,
  extraLedgers: extraLedgersOut, // CHANGED (31 Dec 2026): + posted lines when the sale has no extra-ledger rows
  extraLedgersNet,
  extraLedgersSource, // NEW (31 Dec 2026): SALES_EXTRA_LEDGERS | LEDGER_ENTRIES
  postedTotal: await exports.getPostedCustomerAmount(sale).catch(() => null), // NEW (31 Dec 2026): the party's posted debit
  billReferences,
};
};

// NEW (31 Dec 2026): the extra ledger lines of a sale as POSTED in ledger_transactions
//   (live entries; for a cancelled sale its cancelled entries). Same shape as sales_extra_ledgers rows.
const STANDARD_SALE_REMARKS = ["Customer Account", "Sales Account", "IGST Output", "CGST Output", "SGST Output"];
exports.getPostedExtraLedgers = async (sale, runner = db) => {
  if (!sale || !sale.id) return [];
  const [rows] = await runner.query(
    `SELECT lt.ledger_id, l.ledger_name, lt.entry_type, lt.is_cancelled,
            SUM(lt.amount) AS amount, MAX(lt.remarks) AS remarks
       FROM ledger_transactions lt
       LEFT JOIN ledgers l ON l.id = lt.ledger_id
      WHERE lt.transaction_type = 'SALES' AND lt.reference_id = ?
      GROUP BY lt.ledger_id, l.ledger_name, lt.entry_type, lt.is_cancelled`,
    [sale.id]
  );
  const live = rows.filter((r) => Number(r.is_cancelled) === 0);
  const use = live.length ? live : rows;
  const skipIds = new Set([sale.customer_ledger_id, sale.sales_ledger_id].filter(Boolean).map(Number));
  const gstNames = new Set(["CGST", "SGST", "IGST"]);
  return use
    .filter((r) => !skipIds.has(Number(r.ledger_id))
      && !gstNames.has(String(r.ledger_name || "").trim().toUpperCase())
      && !STANDARD_SALE_REMARKS.includes(String(r.remarks || "").trim())
      && Number(r.amount) !== 0)
    .map((r) => {
      const amount = Math.round(Number(r.amount) * 100) / 100;
      const operation = r.entry_type === "Cr" ? "PLUS" : "MINUS";
      return {
        id: `posted-${r.ledger_id}-${r.entry_type}`,
        sale_id: sale.id,
        ledger_id: r.ledger_id,
        ledger_name: r.ledger_name,
        amount,
        operation,
        comments: r.remarks || null,
        signed_amount: operation === "PLUS" ? amount : -amount,
        source: "LEDGER_ENTRIES",
      };
    });
};

// NEW (31 Dec 2026): the customer's posted debit of a sale (what the ledger statement shows)
exports.getPostedCustomerAmount = async (sale, runner = db) => {
  if (!sale || !sale.id || !sale.customer_ledger_id) return null;
  const [rows] = await runner.query(
    `SELECT is_cancelled, SUM(CASE WHEN entry_type = 'Dr' THEN amount ELSE -amount END) AS amount
       FROM ledger_transactions
      WHERE transaction_type = 'SALES' AND reference_id = ? AND ledger_id = ?
      GROUP BY is_cancelled`,
    [sale.id, sale.customer_ledger_id]
  );
  if (!rows.length) return null;
  const live = rows.find((r) => Number(r.is_cancelled) === 0) || rows[0];
  return Math.round(Number(live.amount || 0) * 100) / 100;
};

const addDays = (dateStr, days) => {
  const d = new Date(dateStr);
  d.setDate(d.getDate() + Number(days || 0));
  return d.toISOString().slice(0, 10);
};

const getOutstandingAmount = async (connection, ledgerId) => {
  const [rows] = await connection.query(
    `
    SELECT COALESCE(SUM(pending_amount), 0) AS total_outstanding
    FROM sales_bill_references
    WHERE ledger_id = ?
      AND pending_amount > 0
      AND status IN ('PENDING', 'PARTIAL')
    `,
    [ledgerId]
  );

  return Number(rows[0]?.total_outstanding || 0);
};

const formatDate = (dateVal) => {
  if (!dateVal) return "";
  const d = new Date(dateVal);
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  return `${dd}-${mm}-${d.getFullYear()}`;
};

const getOverdueBills = async (connection, ledgerId, referenceDate) => {
  const [rows] = await connection.query(
    `
    SELECT
      x.id,
      x.reference_no,
      x.due_date,
      x.bill_amount,
      x.pending_amount,
      x.bill_date,
      DATEDIFF(?, x.due_date) AS duration_days
    FROM (
      SELECT
        sbr.id,
        sbr.reference_no,
        sbr.bill_amount,
        sbr.pending_amount,
        s.sales_date AS bill_date,
        -- due date always follows the ledger's CURRENT credit days
        CASE
          WHEN s.sales_date IS NOT NULL
            THEN DATE_ADD(s.sales_date, INTERVAL COALESCE(l.default_credit_period, 0) DAY)
          ELSE sbr.due_date
        END AS due_date
      FROM sales_bill_references sbr
      LEFT JOIN sales s ON s.id = sbr.sale_id
      INNER JOIN ledgers l ON l.id = sbr.ledger_id
      WHERE sbr.ledger_id = ?
        AND sbr.pending_amount > 0
        AND sbr.status IN ('PENDING', 'PARTIAL')
    ) x
    WHERE x.due_date IS NOT NULL
      AND x.due_date < ?
    ORDER BY x.due_date ASC
    `,
    [referenceDate, ledgerId, referenceDate]
  );

  return rows;
};


// const getOverdueBills = async (connection, ledgerId, referenceDate) => {
//   try {
//     console.log("========== GET OVERDUE BILLS DEBUG ==========");
//     console.log("Ledger ID:", ledgerId);
//     console.log("Reference Date:", referenceDate);

//     const query = `
//       SELECT
//         sbr.id,
//         sbr.reference_no,
//         sbr.voucher_no,
//         sbr.due_date,
//         sbr.bill_amount,
//         sbr.pending_amount,
//         s.sales_date AS bill_date,
//         sbr.status,
//         DATEDIFF(?, sbr.due_date) AS duration_days
//       FROM sales_bill_references sbr
//       LEFT JOIN sales s ON s.id = sbr.sale_id
//       WHERE sbr.ledger_id = ?
//         AND sbr.pending_amount > 0
//         AND sbr.due_date IS NOT NULL
//         AND sbr.due_date < ?
//         AND sbr.status IN ('PENDING', 'PARTIAL')
//       ORDER BY sbr.due_date ASC
//     `;

//     const params = [referenceDate, ledgerId, referenceDate];

//     console.log("SQL Parameters:", params);

//     const [rows] = await connection.query(query, params);

//     console.log("Overdue Bills Found:", rows.length);
//     console.log("Overdue Bills Data:", JSON.stringify(rows, null, 2));

//     console.log("========== END OVERDUE BILLS DEBUG ==========");

//     return rows;

//   } catch (error) {
//     console.error("GET OVERDUE BILLS ERROR:", error);
//     throw error;
//   }
// };

exports.enforceSalesRules = async (
  connection,
  customerLedger,
  salesAmount,
  salesDate
) => {
  const ledgerId = customerLedger.id;
  const creditLimit = Number(customerLedger.credit_limit || 0);

  const netBalance = await getCurrentLedgerBalance(connection, ledgerId);
  const isCr = netBalance < 0;
  const availableCredit = isCr ? Math.abs(netBalance) : 0;
  const currentDrBalance = isCr ? 0 : netBalance;

  // ── Case 1: Customer currently has a credit (Cr) balance ────────────────
  if (isCr && availableCredit > 0) {
    const totalAllowance = availableCredit + creditLimit; // Cr balance + extra credit limit

    const outstanding = await getOutstandingAmount(connection, ledgerId);
    const projectedOutstanding = outstanding + Number(salesAmount || 0);

    if (projectedOutstanding > totalAllowance) {
      const remaining = Math.max(totalAllowance - outstanding, 0);
      const err = new Error(
        `Sale exceeds available credit. Cr Balance: ₹${availableCredit}, Credit Limit: ₹${creditLimit}, Total Allowance: ₹${totalAllowance}, Already Used: ₹${outstanding}, You can order up to: ₹${remaining}`
      );
      err.code = "CREDIT_BALANCE_EXCEEDED";
      err.creditLimitInfo = {
        cr_balance: availableCredit,
        credit_limit: creditLimit,
        total_allowance: totalAllowance,
        current_outstanding: outstanding,
        remaining_amount: remaining,
        new_sale_amount: Number(salesAmount || 0),
        projected_outstanding: projectedOutstanding,
      };
      throw err;
    }
    return;
  }

  // ── Case 2: Customer owes us (Dr) or has no Cr balance ───────────────────
  if (creditLimit > 0) {
    const projectedBalance = currentDrBalance + Number(salesAmount || 0);
    const remaining = creditLimit - currentDrBalance;

    if (projectedBalance > creditLimit) {
      const err = new Error(
        `Credit limit exceeded. Credit Limit: ₹${creditLimit}, Already Used: ₹${currentDrBalance}, You can order up to: ₹${Math.max(remaining, 0)}`
      );
      err.code = "CREDIT_LIMIT_EXCEEDED";
      err.creditLimitInfo = {
        credit_limit: creditLimit,
        used_amount: currentDrBalance,
        remaining_amount: Math.max(remaining, 0),
        new_sale_amount: Number(salesAmount || 0),
        projected_balance: projectedBalance,
      };
      throw err;
    }
  } else {
    const err = new Error(
      `Sale blocked. No credit limit is set for this ledger and it has no credit (Cr) balance.`
    );
    err.code = "NO_CREDIT_FACILITY";
    throw err;
  }

  // Overdue-bill check only applies to Dr customers
  const overdueBills = await getOverdueBills(connection, ledgerId, salesDate);

  if (overdueBills.length > 0) {
    const formattedBills = overdueBills.map((b) => ({
      voucher_no: b.reference_no,
      bill_date: formatDate(b.bill_date),
      bill_amount: Number(b.bill_amount),
      pending_amount: Number(b.pending_amount),
      due_date: formatDate(b.due_date),
      duration_days: Number(b.duration_days),
    }));

    const message = formattedBills
      .map(
        (b) =>
          `Voucher - ${b.voucher_no},Bill Date - ${b.bill_date},Bill Amt - ${b.bill_amount.toFixed(2)},Duration - ${b.duration_days} days`
      )
      .join("\n");

    const err = new Error(message);
    err.code = "OVERDUE_BILLS";
    err.overdueBills = formattedBills;
    throw err;
  }
};

exports.checkOverdueBills = async (connection, ledgerId, referenceDate) => {
  const overdueBills = await getOverdueBills(connection, ledgerId, referenceDate);

  if (overdueBills.length === 0) {
    return [];
  }

  return overdueBills.map((b) => ({
    voucher_no: b.reference_no,
    bill_date: formatDate(b.bill_date),
    bill_amount: Number(b.bill_amount),
    pending_amount: Number(b.pending_amount),
    due_date: formatDate(b.due_date),
    duration_days: Number(b.duration_days),
  }));
};

exports.getInterestConfigBySlab = async (connection, ledgerId, slabType) => {
  const [rows] = await connection.query(
    ` SELECT * FROM ledger_interest_config
    WHERE ledger_id = ?
      AND slab_type = ?
    ORDER BY slab_no ASC LIMIT 1 `,
    [ledgerId, slabType]
  );

  return rows[0] || null;
};

exports.getActiveBillsForReminders = async () => {
  const [rows] = await db.query(`
    SELECT
      sbr.id AS bill_reference_id,
      sbr.sale_id, sbr.ledger_id, sbr.reference_no,
      sbr.pending_amount, sbr.bill_amount, sbr.due_date,
      s.sales_date,
      l.ledger_name, l.default_credit_period,
      lod.customer_name, lod.contact,
      lic.grace_period
    FROM sales_bill_references sbr
    INNER JOIN sales s ON s.id = sbr.sale_id
    INNER JOIN ledgers l ON l.id = sbr.ledger_id
    LEFT JOIN ledger_other_details lod ON lod.ledger_id = sbr.ledger_id
    LEFT JOIN (
      SELECT ledger_id, grace_period
      FROM ledger_interest_config
      WHERE slab_type = 'debit' AND slab_no = 1
    ) lic ON lic.ledger_id = sbr.ledger_id
    WHERE sbr.pending_amount > 0
      AND sbr.status IN ('PENDING','PARTIAL')
  `);
  return rows;
};

exports.hasReminderBeenSentToday = async (billReferenceId, templateName, sentDate) => {
  const [rows] = await db.query(
    `SELECT id FROM whatsapp_reminder_logs
     WHERE sales_bill_reference_id = ? AND template_name = ? AND sent_date = ?`,
    [billReferenceId, templateName, sentDate]
  );
  return rows.length > 0;
};

exports.logReminderSent = async (data) => {
  await db.query(
    `INSERT INTO whatsapp_reminder_logs
      (sales_bill_reference_id, template_name, sent_date, discount_percent, status, response_payload)
     VALUES (?,?,?,?,?,?)`,
    [
      data.bill_reference_id, data.template_name, data.sent_date,
      data.discount_percent || null, data.status || "SENT", data.response_payload || null,
    ]
  );
};

// Date filter on the submission time of the order request.
// Plain ranges on created_at, so your idx_ta_creator_type_created index is used.
const getDateCondition = (filter) => {
  switch (filter) {
    case "today":
      return `AND ta.created_at >= CURDATE() AND ta.created_at < CURDATE() + INTERVAL 1 DAY`;
    case "month":
      return `AND ta.created_at >= DATE_FORMAT(CURDATE(), '%Y-%m-01')
              AND ta.created_at < DATE_FORMAT(CURDATE(), '%Y-%m-01') + INTERVAL 1 MONTH`;
    case "all":
      return ``;
    case "week":
    default:
      // Monday of this week up to now
      return `AND ta.created_at >= CURDATE() - INTERVAL WEEKDAY(CURDATE()) DAY
              AND ta.created_at < CURDATE() + INTERVAL 1 DAY`;
  }
};

// payload_json is longtext. Parse safely (handles double-encoded JSON too).
const parsePayload = (raw) => {
  try {
    let p = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (typeof p === "string") p = JSON.parse(p);
    return p && typeof p === "object" ? p : {};
  } catch (e) {
    return {};
  }
};

// Top 3 cards: always the current month, independent of the tab
exports.getEmployeeOrderStats = async (employeeId) => {
  const [rows] = await db.query(
    `
    SELECT
      COUNT(*) AS total_orders,
      COALESCE(SUM(CASE WHEN ta.status = 'APPROVED' AND NOT (${VC.cancelled("SALES", "ta.final_transaction_id")})
                         AND (ta.final_transaction_id IS NULL OR EXISTS (SELECT 1 FROM sales s_del WHERE s_del.id = ta.final_transaction_id)) THEN 1 ELSE 0 END), 0) AS approved,
      COALESCE(SUM(CASE WHEN ta.status = 'PENDING'  THEN 1 ELSE 0 END), 0) AS pending
    FROM transaction_approvals ta
    WHERE ta.transaction_type = 'SALES'
      AND ta.created_by = ?
      AND ta.created_at >= DATE_FORMAT(CURDATE(), '%Y-%m-01')
      AND ta.created_at < DATE_FORMAT(CURDATE(), '%Y-%m-01') + INTERVAL 1 MONTH
    `,
    [employeeId]
  );
  return rows[0];
};

// Recent orders list with tab filter + pagination
// CHANGED — optional custom range { from, to } (YYYY-MM-DD, inclusive) on the request
// date; when given it replaces the today / week / month / all filter.
exports.getEmployeeOrderHistory = async (employeeId, filter, limit, offset, range = null) => {
  const dateCondition = range
    ? `AND ta.created_at >= ? AND ta.created_at < DATE_ADD(?, INTERVAL 1 DAY)`
    : getDateCondition(filter);
  const dateParams = range ? [range.from, range.to] : [];

  const [approvals] = await db.query(
    `
    SELECT
      ta.id,
      ta.order_no,
      ta.status,
      ta.created_at,
      ta.current_status_message,
      ta.payload_json,
      CASE WHEN ta.status = 'APPROVED' AND ${VC.cancelled("SALES", "ta.final_transaction_id")} THEN 1 ELSE 0 END AS is_cancelled,
      -- NEW (29 Dec 2026): its sales voucher was deleted permanently
      CASE WHEN ta.status = 'APPROVED' AND ta.final_transaction_id IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM sales s_del WHERE s_del.id = ta.final_transaction_id) THEN 1 ELSE 0 END AS is_deleted
    FROM transaction_approvals ta
    WHERE ta.transaction_type = 'SALES'
      AND ta.created_by = ?
      ${dateCondition}
    ORDER BY ta.created_at DESC, ta.id DESC
    LIMIT ? OFFSET ?
    `,
    [employeeId, ...dateParams, limit, offset]
  );

  const [[{ total }]] = await db.query(
    `SELECT COUNT(*) AS total
     FROM transaction_approvals ta
     WHERE ta.transaction_type = 'SALES' AND ta.created_by = ? ${dateCondition}`,
    [employeeId, ...dateParams]
  );

  // customer name + amount come from the saved order payload
  const parsed = approvals.map((a) => ({ a, payload: parsePayload(a.payload_json) }));

  const ledgerIds = [
    ...new Set(
      parsed
        .map((p) => Number(p.payload.customer_ledger_id))
        .filter((id) => Number.isInteger(id) && id > 0)
    ),
  ];

  const ledgerNames = {};
  if (ledgerIds.length) {
    const [ledgers] = await db.query(
      `SELECT id, ledger_name FROM ledgers WHERE id IN (?)`,
      [ledgerIds]
    );
    ledgers.forEach((l) => (ledgerNames[l.id] = l.ledger_name));
  }

  const rows = parsed.map(({ a, payload }) => ({
    id: a.id,
    order_no: a.order_no,
    // CHANGED (Dec 2026): an approved order whose sales voucher was cancelled shows as CANCELLED
    status: Number(a.is_deleted) === 1 ? "DELETED" : Number(a.is_cancelled) === 1 ? "CANCELLED" : a.status, // CHANGED (29 Dec 2026): + DELETED
    is_cancelled: Number(a.is_cancelled) === 1,
    is_deleted: Number(a.is_deleted) === 1,
    created_at: a.created_at,
    status_message: Number(a.is_deleted) === 1 ? "Sales voucher deleted" : Number(a.is_cancelled) === 1 ? "Sales voucher cancelled" : a.current_status_message,
    customer_name:
      ledgerNames[Number(payload.customer_ledger_id)] ||
      payload.ledger_name ||
      payload.customer_name ||
      "-",
    total_amount: Number(payload.total_amount || 0),
  }));

  return { rows, total };
};

// payload items may be an array, a JSON string, or double-encoded JSON
const parseItems = (raw) => {
  try {
    let items = raw;
    if (typeof items === "string") items = JSON.parse(items);
    if (typeof items === "string") items = JSON.parse(items);
    return Array.isArray(items) ? items : [];
  } catch (e) {
    return [];
  }
};

// Products inside one order request (only if it belongs to this employee)
exports.getEmployeeOrderItems = async (employeeId, approvalId) => {
  const [rows] = await db.query(
    `
    SELECT
      ta.id,
      ta.order_no,
      ta.status,
      ta.created_at,
      ta.payload_json
    FROM transaction_approvals ta
    WHERE ta.id = ?
      AND ta.transaction_type = 'SALES'
      AND ta.created_by = ?
    LIMIT 1
    `,
    [approvalId, employeeId]
  );

  if (!rows.length) return null;

  const approval = rows[0];
  const payload = parsePayload(approval.payload_json);
  const rawItems = parseItems(payload.items);

  // stock item names
  const stockIds = [
    ...new Set(
      rawItems
        .map((i) => Number(i.stock_item_id))
        .filter((id) => Number.isInteger(id) && id > 0)
    ),
  ];
  const stockNames = {};
  if (stockIds.length) {
    const [stocks] = await db.query(
      `SELECT id, item_name FROM stock_items WHERE id IN (?)`,
      [stockIds]
    );
    stocks.forEach((s) => (stockNames[s.id] = s.item_name));
  }

  // unit symbols
  const unitIds = [
    ...new Set(
      rawItems
        .map((i) => Number(i.unit_id))
        .filter((id) => Number.isInteger(id) && id > 0)
    ),
  ];
  const unitSymbols = {};
  if (unitIds.length) {
    const [units] = await db.query(
      `SELECT id, symbol FROM units WHERE id IN (?)`,
      [unitIds]
    );
    units.forEach((u) => (unitSymbols[u.id] = u.symbol));
  }

  // customer name
  let customerName = payload.ledger_name || payload.customer_name || "-";
  const customerLedgerId = Number(payload.customer_ledger_id);
  if (Number.isInteger(customerLedgerId) && customerLedgerId > 0) {
    const [ledgerRows] = await db.query(
      `SELECT ledger_name FROM ledgers WHERE id = ?`,
      [customerLedgerId]
    );
    if (ledgerRows.length) customerName = ledgerRows[0].ledger_name;
  }

  const items = rawItems.map((i) => {
    const amount = Number(i.amount || 0);
    const cgstAmount = Number(i.cgst_amount || 0);
    const sgstAmount = Number(i.sgst_amount || 0);
    const igstAmount = Number(i.igst_amount || 0);
    const gstAmount = cgstAmount + sgstAmount + igstAmount;

    return {
      stock_item_id: Number(i.stock_item_id) || null,
      item_name:
        stockNames[Number(i.stock_item_id)] ||
        i.item_name ||
        `Item #${i.stock_item_id}`,
      batch_no: i.batch_no || null,
      qty: Number(i.billed_qty || 0),
      unit: unitSymbols[Number(i.unit_id)] || "",
      rate: Number(i.rate || 0),
      amount,
      cgst_percent: Number(i.cgst_percent || 0),
      cgst_amount: cgstAmount,
      sgst_percent: Number(i.sgst_percent || 0),
      sgst_amount: sgstAmount,
      igst_percent: Number(i.igst_percent || 0),
      igst_amount: igstAmount,
      gst_amount: gstAmount,
      total_amount: Number(i.total_amount || amount + gstAmount),
    };
  });

  const sum = (key) => items.reduce((s, it) => s + Number(it[key] || 0), 0);

  const summary = {
    subtotal: Number(payload.subtotal ?? sum("amount")),
    cgst_total: Number(payload.cgst_total ?? sum("cgst_amount")),
    sgst_total: Number(payload.sgst_total ?? sum("sgst_amount")),
    igst_total: Number(payload.igst_total ?? sum("igst_amount")),
    tax_total: Number(payload.tax_total ?? sum("gst_amount")),
    total_amount: Number(payload.total_amount ?? sum("total_amount")),
  };

  return {
    id: approval.id,
    order_no: approval.order_no,
    status: approval.status,
    order_date: approval.created_at,
    customer_name: customerName,
    items,
    summary,
  };
};

// exports.enforceSalesRules = async (
//   connection,
//   customerLedger,
//   salesAmount,
//   salesDate
// ) => {
//   const ledgerId = customerLedger.id;
//   const creditLimit = Number(customerLedger.credit_limit || 0);

//   const netBalance = await getCurrentLedgerBalance(connection, ledgerId);
//   const isCr = netBalance < 0;
//   const availableCredit = isCr ? Math.abs(netBalance) : 0;

//   // ── Case 1: Customer currently has a credit (Cr) balance ────────────────
//   if (isCr && availableCredit > 0) {
//     const outstanding = await getOutstandingAmount(connection, ledgerId);
//     const projectedOutstanding = outstanding + Number(salesAmount || 0);

//     if (projectedOutstanding > availableCredit) {
//       const err = new Error(
//         `Sale exceeds available credit balance. Available: ${availableCredit}, current outstanding: ${outstanding}, new sale: ${salesAmount}`
//       );
//       err.code = "CREDIT_BALANCE_EXCEEDED";
//       err.creditLimitInfo = {
//         credit_limit: availableCredit,
//         limit_source: "CURRENT_CR_BALANCE",
//         current_outstanding: outstanding,
//         new_sale_amount: Number(salesAmount || 0),
//         projected_outstanding: projectedOutstanding,
//       };
//       throw err;
//     }
//     return; // Cr customer within balance — allow, skip overdue-bill check
//   }

//   // ── Case 2: Customer owes us (Dr) or has no Cr balance ───────────────────
//   let effectiveLimit = 0;
//   let limitSource = null;

//   if (creditLimit > 0) {
//     effectiveLimit = creditLimit;
//     limitSource = "CREDIT_LIMIT";
//   } else {
//     const err = new Error(
//       `Sale blocked. No credit limit is set for this ledger and it has no credit (Cr) balance.`
//     );
//     err.code = "NO_CREDIT_FACILITY";
//     throw err;
//   }

//   const outstanding = await getOutstandingAmount(connection, ledgerId);
//   const projectedOutstanding = outstanding + Number(salesAmount || 0);

//   if (projectedOutstanding > effectiveLimit) {
//     const err = new Error(
//       `Credit limit exceeded. Limit: ${effectiveLimit} (${limitSource}), current outstanding: ${outstanding}, new sale: ${salesAmount}`
//     );
//     err.code = "CREDIT_LIMIT_EXCEEDED";
//     err.creditLimitInfo = {
//       credit_limit: effectiveLimit,
//       limit_source: limitSource,
//       current_outstanding: outstanding,
//       new_sale_amount: Number(salesAmount || 0),
//       projected_outstanding: projectedOutstanding,
//     };
//     throw err;
//   }

//   const overdueBills = await getOverdueBills(connection, ledgerId, salesDate);

//   if (overdueBills.length > 0) {
//     const formattedBills = overdueBills.map((b) => ({
//       voucher_no: b.reference_no,
//       bill_date: formatDate(b.bill_date),
//       bill_amount: Number(b.bill_amount),
//       pending_amount: Number(b.pending_amount),
//       due_date: formatDate(b.due_date),
//       duration_days: Number(b.duration_days),
//     }));

//     const message = formattedBills
//       .map(
//         (b) =>
//           `Voucher - ${b.voucher_no},Bill Date - ${b.bill_date},Bill Amt - ${b.bill_amount.toFixed(2)},Duration - ${b.duration_days} days`
//       )
//       .join("\n");

//     const err = new Error(message);
//     err.code = "OVERDUE_BILLS";
//     err.overdueBills = formattedBills;
//     throw err;
//   }
// };

// exports.enforceSalesRules = async (
//   connection,
//   customerLedger,
//   salesAmount,
//   salesDate
// ) => {
//   const ledgerId = customerLedger.id;
//   const creditLimit = Number(customerLedger.credit_limit || 0);
//   const openingBalance = Number(customerLedger.opening_balance || 0);
//   const balanceType = customerLedger.balance_type;

//   let effectiveLimit = 0;
//   let limitSource = null;

//   if (creditLimit > 0) {
//     effectiveLimit = creditLimit;
//     limitSource = "CREDIT_LIMIT";
//   } else if (balanceType === "Cr" && openingBalance > 0) {
//     effectiveLimit = openingBalance;
//     limitSource = "OPENING_CR_BALANCE";
//   } else {
//     const err = new Error(
//       `Sale blocked. No credit limit is set for this ledger and it has no credit (Cr) opening balance.`
//     );
//     err.code = "NO_CREDIT_FACILITY";
//     throw err;
//   }

//   const outstanding = await getOutstandingAmount(connection, ledgerId);
//   console.log("DEBUG ledgerId:", ledgerId, "outstanding:", outstanding, "effectiveLimit:", effectiveLimit, "source:", limitSource);
//   const projectedOutstanding = outstanding + Number(salesAmount || 0);
//   console.log("DEBUG projectedOutstanding:", projectedOutstanding);

//   if (projectedOutstanding > effectiveLimit) {
//     const err = new Error(
//       `Credit limit exceeded. Limit: ${effectiveLimit} (${limitSource}), current outstanding: ${outstanding}, new sale: ${salesAmount}`
//     );
//     err.code = "CREDIT_LIMIT_EXCEEDED";
//     err.creditLimitInfo = {
//       credit_limit: effectiveLimit,
//       limit_source: limitSource,
//       current_outstanding: outstanding,
//       new_sale_amount: Number(salesAmount || 0),
//       projected_outstanding: projectedOutstanding,
//     };
//     throw err;
//   }

//   const overdueBills = await getOverdueBills(connection, ledgerId, salesDate);

//   if (overdueBills.length > 0) {
//     const formattedBills = overdueBills.map((b) => ({
//       voucher_no: b.reference_no,
//       bill_date: formatDate(b.bill_date),
//       bill_amount: Number(b.bill_amount),
//       pending_amount: Number(b.pending_amount),
//       due_date: formatDate(b.due_date),
//       duration_days: Number(b.duration_days),
//     }));

//     const message = formattedBills
//       .map(
//         (b) =>
//           `Voucher - ${b.voucher_no},Bill Date - ${b.bill_date},Bill Amt - ${b.bill_amount.toFixed(2)},Duration - ${b.duration_days} days`
//       )
//       .join("\n");

//     const err = new Error(message);
//     err.code = "OVERDUE_BILLS";
//     err.overdueBills = formattedBills;
//     throw err;
//   }
// };

// exports.getSalesInvoice = async (saleId) => {
//   const [salesRows] = await db.query(
//       ` SELECT
//           s.*,
//           customer.ledger_name AS customer_name,
//           customer.gst_no AS customer_gst,
//           customerDetails.contact AS customer_mobile,
//           customerDetails.address AS customer_address,
//           customerDetails.firm_name,
//           customerDetails.customer_name,

//           salesLedger.ledger_name AS sales_ledger_name,

//           assignUser.name AS assign_employee_name,
//           underUser.name AS employee_under_name

//       FROM sales s
//       LEFT JOIN ledgers customer ON customer.id = s.customer_ledger_id
//       LEFT JOIN ledger_other_details customerDetails ON customerDetails.ledger_id = s.customer_ledger_id
//       LEFT JOIN ledgers salesLedger ON salesLedger.id = s.sales_ledger_id
//       LEFT JOIN users assignUser ON assignUser.id = s.assign_employee_id
//       LEFT JOIN users underUser ON underUser.id = s.employee_under_id

//       WHERE s.id = ?
//       `,
//       [saleId]
//   );

//   if (!salesRows.length) {
//       return null;
//   }

//   const sale = salesRows[0];

//   // Sales Items

// const [itemRows] = await db.query(
//   `
//   SELECT
//       si.id,
//       si.stock_item_id,

//       si.batch_no,

//       gst.hsn_sac AS hsn_code,

//       si.available_qty,
//       si.billed_qty,

//       si.rate,
//       si.supercash_rate,

//       si.amount,

//       si.igst_percent,
//       si.igst_amount,

//       si.cgst_percent,
//       si.cgst_amount,

//       si.sgst_percent,
//       si.sgst_amount,

//       si.total_amount,
//       si.calculated_alt_unit,

//       stock.alternative_unit_value,
//       stock.base_unit_value,
//       stock.bulk_unit_value,

//       stock.item_name,
//       u.symbol AS unit_name

//   FROM sales_items si

//   LEFT JOIN stock_items stock
//       ON stock.id = si.stock_item_id

//   LEFT JOIN units u
//       ON u.id = si.unit_id

//   LEFT JOIN stock_item_gst_details gst
//       ON gst.stock_item_id = stock.id

//   WHERE si.sale_id = ?

//   ORDER BY si.id ASC
//   `,
//   [saleId]
// );

//   // Extra Ledgers

//   const [extraLedgers] = await db.query(
//       `
//       SELECT

//           sel.*,
//           l.ledger_name

//       FROM sales_extra_ledgers sel

//       LEFT JOIN ledgers l
//           ON l.id = sel.ledger_id

//       WHERE sel.sale_id = ?
//       `,
//       [saleId]
//   );

//   // Bill References

//   const [billReferences] = await db.query(
//       `
//       SELECT *

//       FROM sales_bill_references

//       WHERE sale_id = ?
//       `,
//       [saleId]
//   );

//   return {
//       sale,
//       items: itemRows,
//       extraLedgers,
//       billReferences
//   };
// };
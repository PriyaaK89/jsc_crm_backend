const reportModel = require("../models/partyLedgerReport.model");

// NEW (Package X): ?transaction_type=SALES,RECEIPT (comma list) shows only those types. The
// running balance stays the TRUE ledger balance after each shown row (it is computed over every
// transaction of the period); totals are the shown rows' totals; the closing balance is the
// ledger's real closing balance. Without the parameter nothing changes.
const LEDGER_TYPES = ["OPENING", "SALES", "PURCHASE", "CREDIT_NOTE", "DEBIT_NOTE", "RECEIPT", "PAYMENT", "JOURNAL", "CONTRA", "ADJUSTMENT"];
const parseTypes = (value) => [...new Set(String(value || "").split(",").map((s) => s.trim().toUpperCase()).filter((s) => LEDGER_TYPES.includes(s)))];
const ALL_ROWS = 1000000; // "every row" for the type filter (one party's ledger)

// NEW (31 Dec 2026): the voucher's OTHER ledger lines, printed under the item lines of the
// statement (Tally "detailed" style), so the lines add up to the party's debit / credit:
//   sale ₹17,250 = items ₹16,850 (Sales A/c) + Transport Freight ₹400.
// The ledger the items belong to (Sales A/c, Purchase A/c, Sales Returns, ...) is the one on the
// other side whose amount is closest to the items' total; every other ledger of the voucher is a
// line: "+" when it is on the other side (freight, GST charged), "-" on the party's side
// (discount given). Only vouchers with items; read from the posted entries, nothing is recalculated.
const voucherLinesOf = (r, items) => {
  const list = Array.isArray(r.contra_ledgers) ? r.contra_ledgers : [];
  if (!items || !items.length || list.length < 2) return [];
  const partySide = Number(r.debit || 0) > 0 ? "Dr" : "Cr";
  const itemsTotal = items.reduce((s, it) => s + Number(it.amount || 0), 0);
  let main = null;
  for (const x of list) {
    if (x.entry_type === partySide) continue;
    if (!main || Math.abs(Number(x.amount) - itemsTotal) < Math.abs(Number(main.amount) - itemsTotal)) main = x;
  }
  return list
    .filter((x) => x !== main && Number(x.amount) !== 0)
    .map((x) => ({
      ledger_id: x.ledger_id,
      name: x.name || "",
      amount: Math.round(Number(x.amount) * 100) / 100,
      sign: x.entry_type === partySide ? "-" : "+",
    }));
};

exports.getPartyLedgerReport = async (req, res) => {
  try {
    let { ledger_id, from_date, to_date, search = "", page = 1, limit = 200, } = req.query;

    if (!ledger_id) {
      return res.status(400).json({
        success: false,
        message: "ledger_id is required",
      });
    }

    if (!from_date || !to_date) {
      return res.status(400).json({
        success: false,
        message: "from_date and to_date are required",
      });
    }

    page = Number(page);
    limit = Number(limit);
    const types = parseTypes(req.query.transaction_type); // NEW (Package X)
    // NEW (Package Y): ?include_details=1 (statement export) adds the party's contact details and,
    // per row, the voucher's item lines and narration. Without it the response is unchanged.
    const includeDetails = ["1", "true", "yes"].includes(String(req.query.include_details || "").toLowerCase());

    // ==========================================
    // GET LEDGER DETAILS
    // ==========================================

    const ledgerDetails = await reportModel.getLedgerDetails( ledger_id );
    const openingBalance = await reportModel.getOpeningBalance( ledger_id, from_date );
    let runningBalance = openingBalance;

    const result =
      await reportModel.getPartyLedgerReport({
        ledger_id, from_date, to_date, search,
        // NEW (Package X): with a type filter every row of the period is read (true running balance)
        page: types.length ? 1 : page,
        limit: types.length ? ALL_ROWS : limit,
      });
    const rows = result.rows;
    const formattedRows = [];

    let totalDebit = 0;
    let totalCredit = 0;

    // ==========================================
    // PROCESS REPORT ROWS
    // ==========================================

    for (const row of rows) {
      const amount = Number(row.amount);
      let debit = 0;
      let credit = 0;

      // ==========================================
      // SUPPLIER ACCOUNT LOGIC
      // CR => INCREASE
      // DR => DECREASE
      // ==========================================

      if (row.entry_type === "Dr") {
        debit = amount;
        totalDebit += amount;
        runningBalance -= amount;
      } else {
        credit = amount;
        totalCredit += amount;
        runningBalance += amount;
      }

      formattedRows.push({
        id: row.id,
        transaction_date: row.transaction_date,
        particulars: row.remarks,
        transaction_type: row.transaction_type,
        voucher_no: row.voucher_no,
        reference_id: row.reference_id,
        purchase_ledger_id: row.purchase_ledger_id || null,
        purchase_ledger_name: row.purchase_ledger_name || null,

        debit,
        credit,
        balance: Math.abs(runningBalance),
        balance_type: runningBalance >= 0 ? "Cr" : "Dr",
      });
    }

    // ==========================================
    // NEW (Package X): TRANSACTION TYPE FILTER
    // ==========================================

    let shownRows = formattedRows;
    let totalRecords = result.totalRecords;
    if (types.length) {
      shownRows = formattedRows.filter((r) => types.includes(String(r.transaction_type || "").toUpperCase()));
      totalRecords = shownRows.length;
      totalDebit = shownRows.reduce((s, r) => s + r.debit, 0);
      totalCredit = shownRows.reduce((s, r) => s + r.credit, 0);
    }

    // ==========================================
    // APPLY PAGINATION
    // ==========================================

    const startIndex = (page - 1) * limit;

    const paginatedRows =
      shownRows.slice(
        startIndex,
        startIndex + limit
      );

    // ==========================================
    // NEW (29 Dec 2026): TALLY-STYLE PARTICULARS
    // the voucher's other ledger (largest on the opposite side): Sales A/c, Cash, Bank, Sales
    // Returns, the journal's other ledger, ... The old text stays in `remarks`.
    // ==========================================
    try {
      const contra = await reportModel.getContraLedgers(paginatedRows, ledger_id);
      for (const r of paginatedRows) {
        const list = contra.get(`${String(r.transaction_type || "").toUpperCase()}:${r.reference_id}`) || [];
        const partySide = r.debit > 0 ? "Dr" : "Cr";
        const opposite = list.filter((x) => x.entry_type !== partySide);
        const main = (opposite.length ? opposite : list)[0];
        r.remarks = r.particulars || null;
        r.contra_ledgers = list;
        if (main && main.name) {
          r.particulars = main.name;
          r.particulars_more = Math.max((opposite.length ? opposite : list).length - 1, 0);
        } else {
          r.particulars = r.purchase_ledger_name || r.particulars || null;
          r.particulars_more = 0;
        }
      }
    } catch (e) {
      console.error("party ledger particulars:", e.message); // the report still answers with the old text
    }

    // ==========================================
    // NEW (Package Y): STATEMENT DETAILS
    // ==========================================

    let party = null;
    let dataRows = paginatedRows;
    if (includeDetails) {
      party = await reportModel.getPartyContact(ledger_id);
      const { items, narrations } = await reportModel.getVoucherDetails(paginatedRows);
      const references = await reportModel.getVoucherReferences(paginatedRows, ledger_id); // NEW (29 Dec 2026)
      dataRows = paginatedRows.map((r) => {
        const key = `${String(r.transaction_type || "").toUpperCase()}:${r.reference_id}`;
        const rowItems = items[key] || [];
        return {
          ...r, items: rowItems, narration: narrations[key] || null, reference_no: references.get(key) || null,
          voucher_lines: voucherLinesOf(r, rowItems), // NEW (31 Dec 2026): freight / GST / discount lines under the items
        };
      });
    }

    // ==========================================
    // CLOSING BALANCE
    // ==========================================

    const closingBalance = runningBalance;

    res.status(200).json({

      success: true,
      ledger: ledgerDetails,
      opening_balance: {
        amount: Math.abs(openingBalance),
        type: openingBalance >= 0 ? "Cr" : "Dr",
      },

      // ======================================
      // TOTALS
      // ======================================

      totals: {
        total_debit: totalDebit,
        total_credit: totalCredit,
        over_due_interest: 0,
        closing_balance: Math.abs(closingBalance),
        closing_type: closingBalance >= 0 ? "Cr" : "Dr",
      },

      // ======================================
      // PAGINATION
      // ======================================

      pagination: {
        current_page: page,
        per_page: limit,
        total_records: totalRecords,
        total_pages: Math.ceil( totalRecords / limit ),
      },

      data: dataRows, // CHANGED (Package Y): = paginatedRows unless include_details=1
      ...(types.length ? { transaction_types: types } : {}), // NEW (Package X)
      ...(includeDetails ? { party } : {}), // NEW (Package Y)
    });

  } catch (error) {
    console.log(error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};
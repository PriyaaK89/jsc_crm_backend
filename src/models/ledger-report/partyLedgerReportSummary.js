/**
 * ADD these functions to your existing `models/partyLedgerReport.model.js`
 * (it already has `getLedgerDetails`, reuse that — don't duplicate it).
 *
 * These power the new GET /party-ledger/summary endpoint used by the
 * mobile "Party Ledger" card + Aging Analysis section.
 */

const db = require("../../config/db");
const partyLedgerReportModel = require("../../models/partyLedgerReport.model")
const ledgerModel = require("../../models/ledger.model"); // NEW — current ledger balance
const dashboardModel = require("../../models/dashboardAnalytics.model"); // NEW — overdue (same as dashboard)

// NEW — today's date in IST (the dashboard uses the same)
const todayIst = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

/**
 * NEW — balance figures of a party, from the existing accounting logic only:
 *   ledger_balance / balance_type : ledger.model.getCurrentLedgerBalance (opening balance
 *                                   + every non-cancelled ledger transaction; + Dr, - Cr)
 *   credit_balance                : the ledger's ACTUAL credit (Cr) balance - the amount of
 *                                   that balance when it is on the Cr side, else 0.
 *                                   (Not credit limit minus outstanding.)
 *   outstanding_balance           : the ledger balance when it is on the Dr side, else 0
 *   overdue_amount / overdue_bills: dashboardAnalytics.getLedgerOverdue (unpaid bills past
 *                                   their due date, cancelled sales excluded)
 */
exports.getPartyBalanceFigures = async (ledgerId) => {
    const [balance, overdue] = await Promise.all([
        ledgerModel.getCurrentLedgerBalance(db, ledgerId),
        dashboardModel.getLedgerOverdue(ledgerId, todayIst()),
    ]);
    const b = round2(balance);
    return {
        ledger_balance: Math.abs(b),
        balance_type: b < 0 ? "Cr" : "Dr",
        credit_balance: b < 0 ? Math.abs(b) : 0,
        outstanding_balance: b > 0 ? b : 0,
        overdue_amount: overdue.amount,
        overdue_bills: overdue.bills,
    };
};

// ==========================================
// TOTAL TRANSACTION COUNT (not date-filtered)
// Used for the "Transactions" stat tile on the mobile summary card.
// Your existing report's `totalRecords` is scoped to a from/to date
// range, which is NOT what the summary card wants.
// ==========================================
exports.getLedgerTransactionsCount = async (ledgerId) => {
    const [rows] = await db.query(
        `
        SELECT COUNT(*) AS total
        FROM ledger_transactions
        WHERE ledger_id = ?
        AND is_cancelled = 0
        `,
        [ledgerId]
    );

    return rows[0].total;
};

// ==========================================
// AGING ANALYSIS (FIFO)
// Walks every non-cancelled transaction in date order, matches each
// credit (Cr) against the oldest still-open debit (Dr) entries first,
// then buckets whatever debit amount remains unmatched by its age.
//
// NOTE: this assumes Dr = amount owed increases (invoice), Cr = amount
// owed decreases (payment) — the *conventional* reading. Your existing
// controller comment describes the opposite ("Dr => reduce balance").
// If your data actually follows that inverted convention, swap the
// `if (row.entry_type === "Dr")` branch below with the Cr branch.
//
// If you track bill-wise allocations (you mentioned `maintain_bill_by_bill`
// elsewhere), aging should ideally use that instead of this FIFO
// approximation — let me know and I'll rewrite it against that table.
// ==========================================
exports.getAgingAnalysis = async (ledgerId, asOfDate = new Date(), opening = {}) => {
    const [txnRows] = await db.query(
        `
        SELECT entry_type, amount, transaction_date
        FROM ledger_transactions
        WHERE ledger_id = ?
        AND is_cancelled = 0
        AND transaction_date <= ?
        ORDER BY transaction_date ASC, id ASC
        `,
        [ledgerId, asOfDate]
    );

    const openDebits = [];
    let advance = 0; // credit not yet used against any bill

    const openingAmount = Number(opening.amount) || 0;
    if (opening.type === "Cr") {
        advance = openingAmount;
    } else if (openingAmount > 0) {
        openDebits.push({ amount: openingAmount, date: null }); // oldest due
    }

    for (const row of txnRows) {
        let amount = Number(row.amount);

        if (row.entry_type === "Dr") {
            const used = Math.min(advance, amount);
            advance -= used;
            amount -= used;
            if (amount > 0) openDebits.push({ amount, date: row.transaction_date });
        } else {
            while (amount > 0 && openDebits.length > 0) {
                const used = Math.min(openDebits[0].amount, amount);
                openDebits[0].amount -= used;
                amount -= used;
                if (openDebits[0].amount <= 0) openDebits.shift();
            }
            advance += amount;
        }
    }

    const buckets = { "0-30": 0, "31-60": 0, "61+": 0 };
    const MS_PER_DAY = 1000 * 60 * 60 * 24;
    const today = new Date(asOfDate);

    for (const debit of openDebits) {
        const ageDays = debit.date
            ? Math.floor((today - new Date(debit.date)) / MS_PER_DAY)
            : Infinity; // opening balance counts as 61+

        if (ageDays <= 30) buckets["0-30"] += debit.amount;
        else if (ageDays <= 60) buckets["31-60"] += debit.amount;
        else buckets["61+"] += debit.amount;
    }

    const totalOutstanding = round2(
        buckets["0-30"] + buckets["31-60"] + buckets["61+"]
    );

    return { buckets, totalOutstanding };
};

// ==========================================
// COMBINED SUMMARY for the mobile party card
// Uses exports.getLedgerDetails from your existing report model —
// make sure this file is merged into that same module (or require it).
// ==========================================
exports.getPartyLedgerSummary = async (ledgerId) => {
    const ledger = await partyLedgerReportModel.getLedgerDetails(ledgerId);

    if (!ledger) return null;

    const [agingResult, transactionsCount, figures] = await Promise.all([
        // exports.getAgingAnalysis(ledgerId),
        exports.getAgingAnalysis(ledgerId, new Date(), {
    amount: ledger.opening_balance,
    type: ledger.balance_type,
}),
        exports.getLedgerTransactionsCount(ledgerId),
        exports.getPartyBalanceFigures(ledgerId), // NEW
    ]);

    return {
        ledger_id: ledger.id,
        ledger_name: ledger.ledger_name,
        total_outstanding: agingResult.totalOutstanding,
        credit_limit: Number(ledger.credit_limit || 0),
        transactions_count: transactionsCount,
        gst_verified: !!ledger.gst_verified,

        // NEW — added fields (existing ones unchanged): actual credit balance (green in
        // the app) and overdue (red in the app), see getPartyBalanceFigures
        ...figures,

        // TODO: there's no dispatch/order-status table in this model.
        // "Dispatch: Clear" needs a real query once you tell me which
        // table tracks pending dispatches for a party — e.g. something
        // like `sales_orders WHERE ledger_id = ? AND dispatch_status != 'Cleared'`.
        // Hardcoded for now so the mobile UI has something to render.
        dispatch_status: "Clear",

        aging: {
            "0_30_days": agingResult.buckets["0-30"],
            "31_60_days": agingResult.buckets["31-60"],
            "61_plus_days": agingResult.buckets["61+"],
        },
    };
};
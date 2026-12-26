const db = require("../config/db");

exports.getLedgerDetails = async (
    ledgerId
) => {
    const [rows] = await db.query(
        `
        SELECT
            id,
            ledger_name,
            opening_balance,
            balance_type,
            mailing_name,
            location,
            state,
            country,
            gst_no,
            gst_verified,
            pan_no,
            credit_limit
        FROM ledgers
        WHERE id = ?
        `,
        [ledgerId]
    );

    return rows[0];
};

exports.getOpeningBalance = async ( ledgerId, fromDate ) => {
    const [ledgerRows] = await db.query(
        `
        SELECT
            opening_balance,
            balance_type
        FROM ledgers
        WHERE id = ?
        `,
        [ledgerId]
    );
    let openingBalance = 0;
    if (ledgerRows.length > 0) {
        const ledger = ledgerRows[0];
        openingBalance = Number(ledger.opening_balance || 0);

        // IF DR => NEGATIVE
        // IF CR => POSITIVE

        if (
            ledger.balance_type === "Dr"
        ) {
            openingBalance = -openingBalance;
        }
    }

    const [txnRows] = await db.query(
        `
        SELECT

            entry_type,
            amount

        FROM ledger_transactions

        WHERE ledger_id = ?
        AND transaction_date < ?
        AND is_cancelled = 0

        ORDER BY transaction_date ASC, id ASC
        `,
        [ledgerId, fromDate]
    );

    for (const row of txnRows) {

        const amount = Number(row.amount);

        // FOR SUPPLIER ACCOUNT:
        // DR => REDUCE
        // CR => INCREASE

        if (row.entry_type === "Dr") {
            openingBalance -= amount;
        } else {
            openingBalance += amount;
        }
    }

    return openingBalance;
};


exports.getPartyLedgerReport = async ({
    ledger_id,
    from_date,
    to_date,
    search = "",
    page = 1,
    limit = 20
}) => {

    const offset = (page - 1) * limit;

    // SEARCH FILTER

    let searchCondition = "";
    let searchParams = [];

    if (search) {

        searchCondition = `
            AND (
                lt.transaction_type LIKE ?
                OR lt.voucher_no LIKE ?
                OR lt.remarks LIKE ?
            )
        `;

        searchParams = [
            `%${search}%`,
            `%${search}%`,
            `%${search}%`
        ];
    }

    // TOTAL COUNT

    const [countRows] = await db.query(
        `
        SELECT COUNT(*) AS total

        FROM ledger_transactions lt

        WHERE lt.ledger_id = ?
        AND lt.transaction_date
            BETWEEN ? AND ?
        AND lt.is_cancelled = 0

        ${searchCondition}
        `,
        [
            ledger_id,
            from_date,
            to_date,
            ...searchParams
        ]
    );

    const totalRecords =
        countRows[0].total;

    // GET ALL ROWS TILL PAGE END
    // IMPORTANT FOR RUNNING BALANCE

    const fetchLimit = page * limit;

 const [rows] = await db.query(
    `
    SELECT

        lt.id,
        lt.transaction_date,
        lt.transaction_type,
        lt.voucher_no,
        lt.entry_type,
        lt.amount,
        lt.remarks,
        lt.reference_id,

        l.ledger_name,

        p.purchase_ledger_id,

        pl.ledger_name
        AS purchase_ledger_name

    FROM ledger_transactions lt

    LEFT JOIN ledgers l
        ON l.id = lt.ledger_id

    LEFT JOIN purchases p
        ON p.id = lt.reference_id
        AND lt.transaction_type = 'PURCHASE'

    LEFT JOIN ledgers pl
        ON pl.id = p.purchase_ledger_id

    WHERE lt.ledger_id = ?
    AND lt.transaction_date
        BETWEEN ? AND ?
    AND lt.is_cancelled = 0

    ${searchCondition}

    ORDER BY
        lt.transaction_date ASC,
        lt.id ASC

    LIMIT ?
    `,
    [
        ledger_id,
        from_date,
        to_date,
        ...searchParams,
        fetchLimit
    ]
);
    return {
        rows,
        totalRecords,
        offset,
        limit
    };
};

// =====================================================================================
// NEW (Package Y): details for the Tally-style statement (PDF / Excel export).
// Read only. Used by the report only when ?include_details=1 is sent.
// =====================================================================================

// the party's contact details (address / mobile / firm) - null when none are saved
exports.getPartyContact = async (ledgerId) => {
    const [rows] = await db.query(
        `SELECT lod.address, lod.contact, lod.firm_name
           FROM ledger_other_details lod
          WHERE lod.ledger_id = ?
          ORDER BY lod.id ASC
          LIMIT 1`,
        [ledgerId]
    );
    return rows[0] || null;
};

// inventory lines of the vouchers (by voucher type), same columns the voucher screens read:
//   SALES -> sales_items (billed qty), PURCHASE -> purchase_items (billed qty),
//   CREDIT_NOTE -> credit_note_items (return qty), DEBIT_NOTE -> debit_note_items (return qty)
const ITEM_SOURCES = {
    SALES: { table: "sales_items", key: "sale_id", qty: "billed_qty" },
    PURCHASE: { table: "purchase_items", key: "purchase_id", qty: "billed_qty" },
    CREDIT_NOTE: { table: "credit_note_items", key: "credit_note_id", qty: "return_qty" },
    DEBIT_NOTE: { table: "debit_note_items", key: "debit_note_id", qty: "return_qty" },
};
// voucher narration where the voucher table has one
const NARRATION_SOURCES = {
    PURCHASE: "purchases",
    PAYMENT: "payments",
    RECEIPT: "receipts",
};
const CHUNK = 500;
const chunks = (ids) => {
    const out = [];
    for (let i = 0; i < ids.length; i += CHUNK) out.push(ids.slice(i, i + CHUNK));
    return out;
};

// refs = [{ transaction_type, reference_id }]
// -> { items: { "SALES:12": [line, ...] }, narrations: { "PAYMENT:5": "text" } }
exports.getVoucherDetails = async (refs) => {
    const byType = {};
    for (const r of refs || []) {
        const type = String(r.transaction_type || "").toUpperCase();
        const id = Number(r.reference_id);
        if (!id) continue;
        (byType[type] = byType[type] || new Set()).add(id);
    }

    const items = {};
    for (const [type, src] of Object.entries(ITEM_SOURCES)) {
        const ids = [...(byType[type] || [])];
        for (const part of chunks(ids)) {
            const [rows] = await db.query(
                `SELECT x.${src.key} AS voucher_id,
                        x.id,
                        st.item_name,
                        x.batch_no,
                        x.${src.qty} AS qty,
                        u.symbol AS unit_name,
                        x.rate,
                        x.amount,
                        x.total_amount
                   FROM ${src.table} x
                   LEFT JOIN stock_items st ON st.id = x.stock_item_id
                   LEFT JOIN units u ON u.id = x.unit_id
                  WHERE x.${src.key} IN (?)
                  ORDER BY x.${src.key} ASC, x.id ASC`,
                [part]
            );
            for (const row of rows) {
                const k = `${type}:${row.voucher_id}`;
                (items[k] = items[k] || []).push({
                    item_name: row.item_name,
                    batch_no: row.batch_no || null,
                    qty: Number(row.qty || 0),
                    unit: row.unit_name || "",
                    rate: Number(row.rate || 0),
                    amount: Number(row.amount || 0),
                    total_amount: Number(row.total_amount || row.amount || 0),
                });
            }
        }
    }

    const narrations = {};
    for (const [type, table] of Object.entries(NARRATION_SOURCES)) {
        const ids = [...(byType[type] || [])];
        for (const part of chunks(ids)) {
            const [rows] = await db.query(
                `SELECT id, narration FROM ${table} WHERE id IN (?)`,
                [part]
            );
            for (const row of rows) {
                const text = String(row.narration || "").trim();
                if (text) narrations[`${type}:${row.id}`] = text;
            }
        }
    }
    return { items, narrations };
};

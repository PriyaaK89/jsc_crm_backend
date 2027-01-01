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
// CHANGED (1 Jan 2027, Package 10): + Sales, Credit Note, Debit Note, Journal, Contra (their tables have a
// narration column too; before only Purchase / Payment / Receipt narrations reached the PDF / Excel)
const NARRATION_SOURCES = {
    PURCHASE: "purchases",
    PAYMENT: "payments",
    RECEIPT: "receipts",
    SALES: "sales",
    CREDIT_NOTE: "credit_notes",
    DEBIT_NOTE: "debit_notes",
    JOURNAL: "journal_master",
    CONTRA: "contra_master",
};
// a database without one of these tables / columns keeps answering (that type just has no narration)
const NARRATION_MISSING = (e) => e && (e.code === "ER_NO_SUCH_TABLE" || e.code === "ER_BAD_FIELD_ERROR"
    || /no such table|no such column|unknown column/i.test(String(e.message || "")));
const CHUNK = 500;
const chunks = (ids) => {
    const out = [];
    for (let i = 0; i < ids.length; i += CHUNK) out.push(ids.slice(i, i + CHUNK));
    return out;
};

// NEW (29 Dec 2026): batches of item lines -> Map(lineId -> [{ batch_no, qty, mfg_date, expiry_date }])
//   SALES: sales_item_batches (sales_item_id), PURCHASE: purchase_item_batches (purchase_item_id);
//   credit / debit note lines carry their batch on the line itself
const BATCH_SOURCES = {
    SALES: { table: "sales_item_batches", key: "sales_item_id", extra: "" },
    PURCHASE: { table: "purchase_item_batches", key: "purchase_item_id", extra: ", b.mfg_date, b.expiry_date" },
};
const lineBatches = async (type, lineIds) => {
    const out = new Map();
    const src = BATCH_SOURCES[type];
    if (!src || !lineIds.length) return out;
    for (const part of chunks(lineIds)) {
        let rows = [];
        try {
            [rows] = await db.query(
                `SELECT b.${src.key} AS line_id, b.batch_no, b.qty${src.extra}
                   FROM ${src.table} b
                  WHERE b.${src.key} IN (?)
                  ORDER BY b.${src.key} ASC, b.id ASC`,
                [part]
            );
        } catch (e) {
            if (e && (e.code === "ER_NO_SUCH_TABLE" || e.code === "ER_BAD_FIELD_ERROR" || /no such (table|column)/i.test(e.message || ""))) return out;
            throw e;
        }
        for (const r of rows) {
            if (!r.batch_no) continue;
            const k = Number(r.line_id);
            if (!out.has(k)) out.set(k, []);
            out.get(k).push({
                batch_no: r.batch_no,
                qty: Number(r.qty || 0),
                ...(r.mfg_date !== undefined ? { mfg_date: r.mfg_date || null, expiry_date: r.expiry_date || null } : {}),
            });
        }
    }
    return out;
};

// NEW (29 Dec 2026): Tally-style particulars = the OTHER ledger(s) of each voucher (Sales A/c,
// Cash / Bank, Sales Returns, the journal's other ledger, ...), largest amount first.
// refs = [{ transaction_type, reference_id, entry_type }] of the party ledger's rows
// -> Map("SALES:12" -> [{ ledger_id, name, amount, entry_type }])
exports.getContraLedgers = async (refs, ledgerId) => {
    const out = new Map();
    const byType = {};
    for (const r of refs || []) {
        const type = String(r.transaction_type || "").toUpperCase();
        const id = Number(r.reference_id);
        if (!id || !type) continue;
        (byType[type] = byType[type] || new Set()).add(id);
    }
    for (const [type, set] of Object.entries(byType)) {
        for (const part of chunks([...set])) {
            const [rows] = await db.query(
                `SELECT lt.reference_id, lt.ledger_id, l.ledger_name, lt.entry_type, SUM(lt.amount) AS amount
                   FROM ledger_transactions lt
                   LEFT JOIN ledgers l ON l.id = lt.ledger_id
                  WHERE lt.transaction_type = ? AND lt.reference_id IN (?) AND lt.ledger_id <> ? AND lt.is_cancelled = 0
                  GROUP BY lt.reference_id, lt.ledger_id, l.ledger_name, lt.entry_type`,
                [type, part, ledgerId]
            );
            for (const r of rows) {
                const k = `${type}:${r.reference_id}`;
                if (!out.has(k)) out.set(k, []);
                out.get(k).push({ ledger_id: Number(r.ledger_id), name: r.ledger_name || "", amount: Number(r.amount || 0), entry_type: r.entry_type });
            }
        }
    }
    for (const list of out.values()) list.sort((a, b) => b.amount - a.amount);
    return out;
};

// NEW (29 Dec 2026): the reference number of each voucher (statement option "Show Reference Number")
//   SALES: reference no. · PURCHASE: supplier invoice no. · CREDIT / DEBIT NOTE: original invoice no.
//   RECEIPT / PAYMENT / JOURNAL: the bill numbers it was adjusted against
// -> Map("SALES:12" -> "REF-1, REF-2")
exports.getVoucherReferences = async (refs, ledgerId) => {
    const out = new Map();
    const byType = {};
    for (const r of refs || []) {
        const type = String(r.transaction_type || "").toUpperCase();
        const id = Number(r.reference_id);
        if (!id) continue;
        (byType[type] = byType[type] || new Set()).add(id);
    }
    const add = (k, v) => {
        const t = String(v || "").trim();
        if (!t) return;
        const list = out.get(k) || [];
        if (!list.includes(t)) list.push(t);
        out.set(k, list);
    };
    const QUERIES = {
        SALES: "SELECT id AS vid, reference_no AS ref FROM sales WHERE id IN (?)",
        PURCHASE: "SELECT id AS vid, supplier_invoice_no AS ref FROM purchases WHERE id IN (?)",
        CREDIT_NOTE: `SELECT cn.id AS vid, os.voucher_no AS ref FROM credit_notes cn LEFT JOIN sales os ON os.id = cn.original_sale_id WHERE cn.id IN (?)`,
        DEBIT_NOTE: `SELECT dn.id AS vid, op.voucher_no AS ref FROM debit_notes dn LEFT JOIN purchases op ON op.id = dn.original_purchase_id WHERE dn.id IN (?)`,
        RECEIPT: `SELECT rbr.receipt_id AS vid, sbr.reference_no AS ref FROM receipt_bill_references rbr
                    LEFT JOIN sales_bill_references sbr ON sbr.id = rbr.sales_bill_reference_id
                   WHERE rbr.receipt_id IN (?) ORDER BY rbr.id`,
        PAYMENT: `SELECT pbr.payment_id AS vid, b.reference_no AS ref FROM payment_bill_references pbr
                    LEFT JOIN purchase_bill_references b ON b.id = pbr.purchase_bill_reference_id
                   WHERE pbr.payment_id IN (?) ORDER BY pbr.id`,
        JOURNAL: `SELECT je.journal_id AS vid, jbr.reference_no AS ref FROM journal_bill_references jbr
                    INNER JOIN journal_entries je ON je.id = jbr.journal_entry_id
                   WHERE je.journal_id IN (?) AND (jbr.ledger_id = ? OR jbr.ledger_id IS NULL) ORDER BY jbr.id`,
    };
    for (const [type, sql] of Object.entries(QUERIES)) {
        const ids = [...(byType[type] || [])];
        for (const part of chunks(ids)) {
            let rows = [];
            try {
                [rows] = await db.query(sql, type === "JOURNAL" ? [part, ledgerId] : [part]);
            } catch (e) {
                if (e && (e.code === "ER_NO_SUCH_TABLE" || e.code === "ER_BAD_FIELD_ERROR" || /no such (table|column)/i.test(e.message || ""))) continue;
                throw e;
            }
            for (const r of rows) add(`${type}:${r.vid}`, r.ref);
        }
    }
    const flat = new Map();
    for (const [k, list] of out.entries()) flat.set(k, list.join(", "));
    return flat;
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
            // NEW (29 Dec 2026): batch details of the lines (sales / purchase keep them per batch)
            const batchesOf = await lineBatches(type, rows.map((r) => r.id));
            for (const row of rows) {
                const k = `${type}:${row.voucher_id}`;
                (items[k] = items[k] || []).push({
                    item_name: row.item_name,
                    batch_no: row.batch_no || null,
                    batches: batchesOf.get(Number(row.id)) || (row.batch_no ? [{ batch_no: row.batch_no, qty: Number(row.qty || 0) }] : []),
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
            let rows = [];
            try {
                [rows] = await db.query(
                    `SELECT id, narration FROM ${table} WHERE id IN (?)`,
                    [part]
                );
            } catch (e) {
                if (!NARRATION_MISSING(e)) throw e; // NEW (Package 10)
            }
            for (const row of rows) {
                const text = String(row.narration || "").trim();
                if (text) narrations[`${type}:${row.id}`] = text;
            }
        }
    }
    return { items, narrations };
};

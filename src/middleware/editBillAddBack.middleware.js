// middleware/editBillAddBack.middleware.js — NEW (31 Dec 2026)
// Full Edit of an ACTIVE voucher: its own bill adjustments still count in the bills' pending amounts,
// so its edit screen would show a bill it has (partly) settled as already settled.
// While a voucher is edited, the CRM adds ?edit_voucher=<TYPE>:<id> to the pending-bill lists;
// this middleware adds THAT voucher's adjustment back to each bill it adjusted (exactly what
// Cancel would give back: voucherCancel.service restorePlan) and lists a bill that is pending only
// because of it. Nothing is written. Without the parameter, or for a cancelled voucher (its
// adjustments are already given back), the answer is unchanged.
const db = require("../config/db");
const S = require("../services/voucher/voucherCancel.service");

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const TABLE = { SALES: "sales_bill_references", PURCHASE: "purchase_bill_references" };

const extraRows = async (table, ids, ledgerId) => {
  if (!ids.length) return [];
  const sql = table === "sales_bill_references"
    ? `SELECT b.id, b.reference_no, b.reference_type, b.bill_amount, b.pending_amount, b.due_date, b.status,
              s.voucher_no, s.sales_date AS bill_date, 'SALES' AS source
         FROM sales_bill_references b LEFT JOIN sales s ON s.id = b.sale_id
        WHERE b.id IN (?)${ledgerId ? " AND b.ledger_id = ?" : ""}`
    : `SELECT b.id, b.reference_no, b.reference_type, b.bill_amount, b.pending_amount, b.due_date, b.status,
              p.purchase_date, 'PURCHASE' AS source
         FROM purchase_bill_references b LEFT JOIN purchases p ON p.id = b.purchase_id
        WHERE b.id IN (?)${ledgerId ? " AND b.ledger_id = ?" : ""}`;
  const [rows] = await db.query(sql, ledgerId ? [ids, ledgerId] : [ids]);
  return rows;
};

// defaultTable: the bill table of the list ("sales_bill_references" / "purchase_bill_references");
// a row with source SALES / PURCHASE (journal list) uses that table instead.
// ledgerOf(req): the party of the list (only its bills are added).
const editBillAddBack = (defaultTable, ledgerOf, { mixed = false } = {}) => async (req, res, next) => { // mixed: sales + purchase bills (journal)
  try {
    const raw = String(req.query.edit_voucher || "");
    const m = raw.match(/^([A-Z_]+):(\d+)$/i);
    if (!m) return next();
    const type = String(m[1]).toUpperCase();
    const id = Number(m[2]);
    if (!S.TYPES.includes(type)) return next();
    const [[c]] = await db.query(
      "SELECT COUNT(*) AS n, COALESCE(SUM(is_cancelled = 1), 0) AS cancelled FROM ledger_transactions WHERE transaction_type = ? AND reference_id = ?",
      [type, id]);
    if (!Number(c.n) || Number(c.cancelled) > 0) return next(); // not posted / cancelled: nothing to add back
    const plan = await S.restorePlan(db, type, id);
    if (!plan.length) return next();
    const back = new Map(plan.map((p) => [`${p.table}:${p.id}`, r2(p.amount)]));
    const ledgerId = Number(ledgerOf(req)) || null;

    const json = res.json.bind(res);
    res.json = (body) => {
      const done = (b) => json(b);
      try {
        if (!body || body.success === false) return done(body);
        const holder = Array.isArray(body.data) ? body : body.data && Array.isArray(body.data.bills) ? body.data : null;
        const isReceiptShape = !holder && body.data && typeof body.data === "object" && "ledger_balance" in body.data;
        const list = holder ? (holder === body ? body.data : body.data.bills) : isReceiptShape ? [] : null;
        if (!list) return done(body);
        const seen = new Set();
        for (const b of list) {
          const table = TABLE[String(b.source || "").toUpperCase()] || defaultTable;
          const k = `${table}:${b.id}`;
          if (back.has(k)) { b.pending_amount = r2(Number(b.pending_amount || 0) + back.get(k)); b.edit_added_back = back.get(k); }
          seen.add(k);
        }
        const missing = plan.filter((p) => !seen.has(`${p.table}:${p.id}`) && (mixed || p.table === defaultTable));
        if (!missing.length) return done(body);
        Promise.all([...new Set(missing.map((p) => p.table))].map((t) =>
          extraRows(t, missing.filter((p) => p.table === t).map((p) => p.id), ledgerId).then((rows) => rows.map((r) => ({ t, r })))))
          .then((groups) => {
            for (const { t, r } of groups.flat()) {
              const add = back.get(`${t}:${r.id}`) || 0;
              const row = { ...r, pending_amount: r2(Number(r.pending_amount || 0) + add), edit_added_back: add };
              if (!mixed) delete row.source;
              list.push(row);
            }
            if (isReceiptShape) body.data = { ...body.data, bills: list, ledger_balance: null };
            done(body);
          })
          .catch((e) => { console.error("editBillAddBack:", e.message); done(body); });
        return res;
      } catch (e) {
        console.error("editBillAddBack:", e.message);
        return done(body);
      }
    };
    return next();
  } catch (e) {
    console.error("editBillAddBack:", e.message);
    return next(); // never stops the list
  }
};

module.exports = { editBillAddBack };

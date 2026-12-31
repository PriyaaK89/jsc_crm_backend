// services/voucher/voucherEdit.service.js — NEW (31 Dec 2026): edit the DETAILS of a CANCELLED voucher.
//
// Only fields that do not change any amount, ledger, item or stock can be edited:
//   date, narration, reference / supplier invoice no., transport / dispatch / consignee details,
//   and on Receipt / Payment / Contra / Journal lines: cheque / UTR no., bank name, line remarks.
// The voucher stays CANCELLED. Reactivate (voucherCancel.service.reactivateVoucher, unchanged)
// later un-flags the SAME ledger rows, so the accounting comes back exactly as it was — with the
// edited date / details — and nothing is posted twice.
//
// A date change moves, in the same transaction, everything that carries the voucher's date:
//   ledger_transactions.transaction_date, stock_transactions.transaction_date (Sales / Purchase /
//   Credit Note / Debit Note), and the due date of the voucher's own bill (moved by the same
//   number of days, so the credit period stays the same). The new date must be in the same
//   financial year (April–March) as the voucher number, and inside the voucher type's date range.
// A changed Sales reference no. / Purchase supplier invoice no. also renames the voucher's own bill
// when that bill was named after it (as the create screens do).
// Every edit is written to voucher_edit_history (who, when, why, before -> after).
const S = require("./voucherCancel.service");
const validateVoucherDate = require("../../utils/validateVoucherDate");

const { CONFIG, VoucherCancelError: Err, checkType } = S;
const NO_TABLE = (e) => e && (e.code === "ER_NO_SUCH_TABLE" || /no such table/i.test(e.message || ""));
const BAD_FIELD = (e) => e && (e.code === "ER_BAD_FIELD_ERROR" || /no such column/i.test(e.message || ""));
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const day = (v) => (v ? (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10) : null);

// ------------------------------------------------------------------ what can be edited
const f = (key, label, kind = "text", max = 255) => ({ key, label, kind, max });
const TRANSPORT = [
  f("dispatch_doc_no", "Dispatch doc. no.", "text", 100),
  f("transport_name", "Transport name"),
  f("destination", "Destination"),
  f("bill_t_no", "Bilty / LR no.", "text", 100),
  f("vehicle_no", "Vehicle no.", "text", 50),
];
const CONSIGNEE = [
  f("dealer_name", "Consignee / dealer name"),
  f("proprietor_name", "Proprietor name"),
  f("consignee_contact_no", "Consignee contact no.", "text", 20),
  f("consignee_address", "Consignee address", "textarea", 500),
  f("consignee_gstn_no", "Consignee GSTIN", "text", 20),
];
const NARRATION = f("narration", "Narration", "textarea", 1000);

const FIELDS = {
  SALES: [f("sales_date", "Voucher date", "date"), f("reference_no", "Reference no.", "text", 100), NARRATION, ...TRANSPORT,
    f("eway_number", "E-way bill no.", "text", 50), f("transporter_gst", "Transporter GSTIN", "text", 20), f("delivery_place", "Delivery place"), ...CONSIGNEE],
  PURCHASE: [f("purchase_date", "Voucher date", "date"), f("supplier_invoice_no", "Supplier invoice no.", "text", 100), NARRATION, ...TRANSPORT, ...CONSIGNEE],
  RECEIPT: [f("receipt_date", "Voucher date", "date"), NARRATION],
  PAYMENT: [f("payment_date", "Voucher date", "date"), NARRATION],
  CONTRA: [f("contra_date", "Voucher date", "date"), NARRATION],
  JOURNAL: [f("journal_date", "Voucher date", "date"), NARRATION],
  CREDIT_NOTE: [f("credit_note_date", "Voucher date", "date"), NARRATION, ...TRANSPORT, f("transporter", "Transporter"),
    f("eway_number", "E-way bill no.", "text", 50), f("transporter_gst", "Transporter GSTIN", "text", 20), f("delivery_place", "Delivery place")],
  DEBIT_NOTE: [f("debit_note_date", "Voucher date", "date"), NARRATION, ...TRANSPORT,
    f("eway_number", "E-way bill no.", "text", 50), f("transporter_gst", "Transporter GSTIN", "text", 20), f("delivery_place", "Delivery place")],
};

// lines (Receipt / Payment / Contra / Journal): only the text of a line, never its ledger or amount
const LINES = {
  RECEIPT: { table: "receipt_entries", fk: "receipt_id", fields: [f("transaction_no", "Cheque / UTR no.", "text", 100), f("bank_name", "Bank name", "text", 150)] },
  PAYMENT: { table: "payment_entries", fk: "payment_id", fields: [f("transaction_no", "Cheque / UTR no.", "text", 100), f("bank_name", "Bank name", "text", 150)] },
  CONTRA: { table: "contra_entries", fk: "contra_id", fields: [f("bank_name", "Bank name", "text", 150), f("remarks", "Line remarks")] },
  JOURNAL: { table: "journal_entries", fk: "journal_id", fields: [f("remarks", "Line remarks")] },
};

// the voucher's own bill, and which field names it
const OWN_BILL = {
  SALES: { table: "sales_bill_references", key: "sale_id", field: "reference_no",
    name: (v) => (v.reference_no ? String(v.reference_no) : v.voucher_no || null) },
  PURCHASE: { table: "purchase_bill_references", key: "purchase_id", field: "supplier_invoice_no",
    name: (v) => (v.supplier_invoice_no ? String(v.supplier_invoice_no) : v.voucher_no || null) },
};
const STOCK_TYPES = ["SALES", "PURCHASE", "CREDIT_NOTE", "DEBIT_NOTE"];

// ------------------------------------------------------------------ helpers
const maybe = async (conn, sql, params) => {
  try {
    const [rows] = await conn.query(sql, params);
    return rows;
  } catch (e) {
    if (NO_TABLE(e) || BAD_FIELD(e)) return [];
    throw e;
  }
};

const hasHistoryTable = async (conn) => {
  try {
    await conn.query("SELECT id FROM voucher_edit_history WHERE 1 = 0");
    return true;
  } catch (e) {
    if (NO_TABLE(e)) return false;
    throw e;
  }
};

// real column sizes (VARCHAR length) when the database tells them; else the defaults above
const sizeCache = new Map();
const columnSizes = async (conn, table) => {
  if (sizeCache.has(table)) return sizeCache.get(table);
  const out = {};
  try {
    const [rows] = await conn.query(
      `SELECT COLUMN_NAME AS c, CHARACTER_MAXIMUM_LENGTH AS n FROM information_schema.columns
        WHERE table_schema = DATABASE() AND table_name = ?`, [table]);
    for (const r of rows) if (r.n) out[r.c] = Math.min(Number(r.n), 65535);
  } catch (_) { /* no information_schema (test database) */ }
  sizeCache.set(table, out);
  return out;
};

const isRealDate = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ""))) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
// financial year (April–March) a date belongs to: 2026-05-10 -> 2026
const fyOf = (s) => {
  const y = Number(String(s).slice(0, 4));
  const m = Number(String(s).slice(5, 7));
  return m >= 4 ? y : y - 1;
};
const addDays = (s, n) => {
  const d = new Date(`${String(s).slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const clean = (v) => {
  if (v === undefined || v === null) return null;
  const s = String(v).replace(/\r\n/g, "\n").trim();
  return s === "" ? null : s;
};
const same = (a, b, kind) => (kind === "date" ? day(a) === day(b) : clean(a) === clean(b));
const shown = (v, kind) => (kind === "date" ? day(v) : clean(v));

const loadVoucher = async (conn, type, id, lock) => {
  const c = CONFIG[type];
  const [rows] = await conn.query(`SELECT * FROM ${c.table} WHERE id = ?${lock ? " FOR UPDATE" : ""}`, [id]);
  if (!rows.length) throw new Err(404, `${c.label} voucher not found`, "NOT_FOUND");
  const [lt] = await conn.query(
    `SELECT id, is_cancelled FROM ledger_transactions WHERE transaction_type = ? AND reference_id = ?${lock ? " FOR UPDATE" : ""}`,
    [type, id]);
  return { c, v: rows[0], lt };
};
const isCancelled = (c, v, lt) =>
  lt.some((r) => Number(r.is_cancelled) === 1) || (c.hasStatus && String(v.status || "").toUpperCase() === "CANCELLED");

const liveCancellation = async (conn, type, id, lock) => {
  let rows = await maybe(conn,
    `SELECT id, details_json FROM voucher_cancellations WHERE voucher_type = ? AND voucher_id = ? AND live_flag = 1
      ORDER BY id DESC LIMIT 1${lock ? " FOR UPDATE" : ""}`, [type, id]);
  if (!rows.length) {
    // before sql/VD1 (no live_flag): the newest history row
    rows = await maybe(conn, `SELECT id, details_json FROM voucher_cancellations WHERE voucher_type = ? AND voucher_id = ?
      ORDER BY id DESC LIMIT 1${lock ? " FOR UPDATE" : ""}`, [type, id]);
  }
  return rows[0] || null;
};

const loadLines = async (conn, type, id) => {
  const L = LINES[type];
  if (!L) return [];
  return maybe(conn,
    `SELECT e.*, l.ledger_name FROM ${L.table} e LEFT JOIN ledgers l ON l.id = e.ledger_id WHERE e.${L.fk} = ? ORDER BY e.id`, [id]);
};

const parse = (raw) => { try { return raw ? JSON.parse(raw) : null; } catch (_) { return null; } };

const historyOf = async (conn, type, id) => {
  const rows = await maybe(conn,
    `SELECT h.id, h.reason, h.changes_json, h.lines_json, h.effects_json, h.edited_by, h.edited_at, u.name AS edited_by_name
       FROM voucher_edit_history h LEFT JOIN users u ON u.id = h.edited_by
      WHERE h.voucher_type = ? AND h.voucher_id = ? ORDER BY h.id DESC`, [type, id]);
  return rows.map((r) => ({
    id: Number(r.id),
    reason: r.reason,
    edited_by: r.edited_by ? Number(r.edited_by) : null,
    edited_by_name: r.edited_by_name || null,
    edited_at: r.edited_at,
    changes: parse(r.changes_json) || [],
    lines: parse(r.lines_json) || [],
    effects: parse(r.effects_json) || {},
  }));
};

// ------------------------------------------------------------------ the edit form (no change)
const getEditForm = async (conn, rawType, id, { allowActive = false, allowCancelled = true } = {}) => { // CHANGED (31 Dec 2026): + rights
  const type = checkType(rawType);
  const { c, v, lt } = await loadVoucher(conn, type, id, false);
  const cancelled = isCancelled(c, v, lt);
  const sizes = await columnSizes(conn, c.table);
  const fields = FIELDS[type]
    .filter((x) => Object.prototype.hasOwnProperty.call(v, x.key))
    .map((x) => ({ ...x, max: sizes[x.key] ? Math.min(sizes[x.key], x.kind === "date" ? 10 : sizes[x.key]) : x.max, value: shown(v[x.key], x.kind) }));
  const L = LINES[type];
  let lines = [];
  if (L) {
    const lineSizes = await columnSizes(conn, L.table);
    lines = (await loadLines(conn, type, id)).map((e) => ({
      id: Number(e.id),
      ledger_name: e.ledger_name || (e.ledger_id ? `Ledger #${e.ledger_id}` : ""),
      amount: r2(e.amount),
      entry_type: e.entry_type || null,
      fields: L.fields.filter((x) => Object.prototype.hasOwnProperty.call(e, x.key))
        .map((x) => ({ ...x, max: lineSizes[x.key] || x.max, value: shown(e[x.key], x.kind) })),
    })).filter((e) => e.fields.length);
  }
  const setUp = await hasHistoryTable(conn);
  let problem = null;
  // CHANGED (31 Dec 2026): active vouchers too, with EDIT_ACTIVE_VOUCHER
  if (!cancelled && !allowActive) problem = "Editing an active voucher needs the EDIT_ACTIVE_VOUCHER permission.";
  else if (cancelled && !allowCancelled) problem = "Editing a cancelled voucher needs the EDIT_CANCELLED_VOUCHER permission.";
  else if (!setUp) problem = "Editing vouchers is not set up yet: run sql/VE1_voucher_edit_history.sql.";
  return {
    voucher_type: type,
    voucher_label: c.label,
    voucher_id: Number(v.id),
    voucher_no: v.voucher_no || null,
    voucher_date: day(v[c.date]),
    amount: r2(v[c.amount]),
    is_cancelled: cancelled,
    can_edit: (cancelled ? allowCancelled : allowActive) && setUp && (fields.length > 0 || lines.length > 0), // CHANGED (31 Dec 2026)
    problem,
    fields,
    lines,
    history: setUp ? await historyOf(conn, type, id) : [],
  };
};

const getHistory = async (conn, rawType, id) => historyOf(conn, checkType(rawType), id);

// ------------------------------------------------------------------ save (inside the caller's transaction)
// body: { reason, changes: { <field>: value, ... }, lines: [{ id, <field>: value, ... }] }
const saveEdit = async (conn, { type: rawType, id, reason, changes, lines, userId, allowActive = false, allowCancelled = true }) => { // CHANGED (31 Dec 2026): + rights
  const type = checkType(rawType);
  const why = String(reason || "").trim();
  if (why.length < 3) throw new Err(400, "Give the reason for the change (at least 3 characters)", "REASON_REQUIRED");
  if (!(await hasHistoryTable(conn))) {
    throw new Err(503, "Editing cancelled vouchers is not set up yet: run sql/VE1_voucher_edit_history.sql", "NOT_SET_UP");
  }
  const { c, v, lt } = await loadVoucher(conn, type, id, true);
  // CHANGED (31 Dec 2026): an active voucher can be edited with EDIT_ACTIVE_VOUCHER (its ledger / stock rows
  // and own bill follow a date change exactly as for a cancelled one; it stays active)
  const wasCancelled = isCancelled(c, v, lt);
  if (!wasCancelled && !allowActive) {
    throw new Err(403, `${c.label} ${v.voucher_no || `#${id}`} is active. Editing an active voucher needs the EDIT_ACTIVE_VOUCHER permission.`, "NEEDS_EDIT_ACTIVE_VOUCHER");
  }
  if (wasCancelled && !allowCancelled) {
    throw new Err(403, "Editing a cancelled voucher needs the EDIT_CANCELLED_VOUCHER permission.", "NEEDS_EDIT_CANCELLED_VOUCHER");
  }

  // ---- header fields
  const allowed = FIELDS[type].filter((x) => Object.prototype.hasOwnProperty.call(v, x.key));
  const byKey = new Map(allowed.map((x) => [x.key, x]));
  const input = changes && typeof changes === "object" && !Array.isArray(changes) ? changes : {};
  const sizes = await columnSizes(conn, c.table);
  const set = {};
  const diff = [];
  for (const [key, raw] of Object.entries(input)) {
    const x = byKey.get(key);
    if (!x) throw new Err(400, `"${key}" cannot be edited on a ${c.label} voucher`, "FIELD_NOT_EDITABLE");
    if (x.kind === "date") {
      const s = clean(raw);
      if (!s || !isRealDate(s)) throw new Err(400, `${x.label} must be a valid date (YYYY-MM-DD)`, "BAD_DATE");
      if (same(v[key], s, "date")) continue;
      set[key] = s;
    } else {
      const s = clean(raw);
      const max = sizes[key] || x.max;
      if (s && s.length > max) throw new Err(400, `${x.label} can have at most ${max} characters`, "TOO_LONG");
      if (same(v[key], s, x.kind)) continue;
      set[key] = s;
    }
    diff.push({ field: key, label: x.label, from: shown(v[key], x.kind), to: set[key] });
  }

  // ---- line fields
  const L = LINES[type];
  const lineInput = Array.isArray(lines) ? lines : [];
  const lineSets = [];
  const lineDiff = [];
  if (lineInput.length) {
    if (!L) throw new Err(400, `${c.label} vouchers have no editable lines`, "FIELD_NOT_EDITABLE");
    const current = new Map((await loadLines(conn, type, id)).map((e) => [Number(e.id), e]));
    const lineSizes = await columnSizes(conn, L.table);
    for (const li of lineInput) {
      const lid = Number(li && li.id);
      const e = current.get(lid);
      if (!e) throw new Err(400, `Line #${li && li.id} does not belong to this voucher`, "BAD_LINE");
      const lset = {};
      for (const [key, raw] of Object.entries(li)) {
        if (key === "id") continue;
        const x = L.fields.find((y) => y.key === key);
        if (!x || !Object.prototype.hasOwnProperty.call(e, key)) throw new Err(400, `"${key}" cannot be edited on a voucher line`, "FIELD_NOT_EDITABLE");
        const s = clean(raw);
        const max = lineSizes[key] || x.max;
        if (s && s.length > max) throw new Err(400, `${x.label} can have at most ${max} characters`, "TOO_LONG");
        if (same(e[key], s, x.kind)) continue;
        lset[key] = s;
        lineDiff.push({ line_id: lid, ledger_name: e.ledger_name || null, field: key, label: x.label, from: shown(e[key], x.kind), to: s });
      }
      if (Object.keys(lset).length) lineSets.push({ id: lid, set: lset });
    }
  }
  if (!diff.length && !lineDiff.length) throw new Err(400, "Nothing was changed", "NO_CHANGES");

  // ---- the date: same financial year as the number, inside the voucher type's range
  const oldDate = day(v[c.date]);
  const newDate = set[c.date] || null;
  if (newDate) {
    if (oldDate && fyOf(newDate) !== fyOf(oldDate)) {
      throw new Err(400, `The new date must be in the same financial year as the voucher (${fyOf(oldDate)}-${String(fyOf(oldDate) + 1).slice(2)})`, "OTHER_YEAR");
    }
    try {
      await validateVoucherDate(conn, type, newDate);
    } catch (e) {
      if (e instanceof Err) throw e;
      throw new Err(400, e && e.message ? e.message : "This date is not allowed for this voucher type", "DATE_NOT_ALLOWED");
    }
  }

  const effects = {};
  const before = {};
  for (const k of Object.keys(set)) before[k] = v[k] === undefined ? null : v[k];

  // 1) the voucher row
  if (Object.keys(set).length) {
    const keys = Object.keys(set);
    await conn.query(`UPDATE ${c.table} SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...keys.map((k) => set[k]), id]);
  }

  // 2) a new date: ledger entries, stock entries and the own bill's due date follow
  if (newDate) {
    const [a] = await conn.query(
      `UPDATE ledger_transactions SET transaction_date = ? WHERE transaction_type = ? AND reference_id = ?`, [newDate, type, id]);
    effects.ledger_rows_redated = a.affectedRows || 0;
    if (STOCK_TYPES.includes(type)) {
      const [b] = await conn.query(
        `UPDATE stock_transactions SET transaction_date = ? WHERE reference_type = ? AND reference_id = ?`, [newDate, type, id]);
      effects.stock_rows_redated = b.affectedRows || 0;
    }
  }

  // 3) the voucher's own bill: due date moved by the same days, renamed with its reference
  const ob = OWN_BILL[type];
  if (ob) {
    const bills = await maybe(conn, `SELECT id, reference_no, due_date FROM ${ob.table} WHERE ${ob.key} = ? FOR UPDATE`, [id]);
    const shift = newDate && oldDate ? daysBetween(oldDate, newDate) : 0;
    const oldName = ob.name(v);
    const renamed = Object.prototype.hasOwnProperty.call(set, ob.field);
    const newName = renamed ? ob.name({ ...v, [ob.field]: set[ob.field] }) : oldName;
    const billChanges = [];
    for (const b of bills) {
      const upd = {};
      if (shift && b.due_date) upd.due_date = addDays(day(b.due_date), shift);
      if (renamed && oldName && b.reference_no === oldName && newName && newName !== oldName) upd.reference_no = newName;
      if (!Object.keys(upd).length) continue;
      const keys = Object.keys(upd);
      await conn.query(`UPDATE ${ob.table} SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...keys.map((k) => upd[k]), b.id]);
      billChanges.push({ table: ob.table, id: Number(b.id), from: { reference_no: b.reference_no, due_date: day(b.due_date) }, to: upd });
    }
    if (billChanges.length) effects.bills = billChanges;

    // keep the cancellation record (what Reactivate reads) in step with the renamed bill
    const renames = new Map(billChanges.filter((x) => x.to.reference_no).map((x) => [x.id, x.to.reference_no]));
    if (renames.size) {
      const log = await liveCancellation(conn, type, id, true);
      const det = log ? parse(log.details_json) : null;
      if (det && Array.isArray(det.bills_voided)) {
        let touched = false;
        for (const bv of det.bills_voided) {
          if (bv.table === ob.table && renames.has(Number(bv.id))) { bv.reference_no = renames.get(Number(bv.id)); touched = true; }
        }
        if (touched) await conn.query(`UPDATE voucher_cancellations SET details_json = ? WHERE id = ?`, [JSON.stringify(det), log.id]);
      }
    }
  }

  // 4) the cancellation record shows the voucher's current date
  const log = await liveCancellation(conn, type, id, true);
  if (newDate && log) await conn.query(`UPDATE voucher_cancellations SET voucher_date = ? WHERE id = ?`, [newDate, log.id]);

  // 5) lines
  for (const ls of lineSets) {
    const keys = Object.keys(ls.set);
    await conn.query(`UPDATE ${L.table} SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ? AND ${L.fk} = ?`,
      [...keys.map((k) => ls.set[k]), ls.id, id]);
  }

  // 6) history
  const [ins] = await conn.query(
    `INSERT INTO voucher_edit_history (voucher_type, voucher_id, voucher_no, cancellation_id, reason, changes_json, lines_json, effects_json, before_json, edited_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [type, id, v.voucher_no || null, log ? log.id : null, why.slice(0, 500), JSON.stringify(diff), JSON.stringify(lineDiff),
      JSON.stringify(effects), JSON.stringify(before), userId || null]);

  return {
    voucher_type: type,
    voucher_label: c.label,
    voucher_id: Number(id),
    voucher_no: v.voucher_no || null,
    voucher_date: newDate || oldDate,
    edit_id: ins.insertId,
    changes: diff,
    lines: lineDiff,
    effects,
    still_cancelled: wasCancelled, // CHANGED (31 Dec 2026): an active voucher stays active
  };
};

module.exports = { FIELDS, LINES, getEditForm, getHistory, saveEdit, _sizeCache: sizeCache, _fyOf: fyOf };

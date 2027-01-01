// services/voucher/voucherRepost.service.js — NEW (31 Dec 2026): FULL edit of a CANCELLED voucher.
//
// The edited voucher is posted by the voucher's OWN create code (sales / purchase / receipt / payment /
// journal / contra / credit note / debit note controller), so GST, items, batches, stock, extra ledgers,
// customer / sales / tax ledger rows, bill references, credit-limit / overdue / negative-stock rules and
// additional discount are exactly the same as when a voucher is created. Only three things differ, and
// they are switched by this file through small hooks in each create controller:
//   begin()  - checks, full copy of the old voucher, and its old rows removed (they were cancelled:
//              nothing of them counted any more)
//   voucherData / header() - the SAME id and number: the header row is UPDATED instead of inserted
//   finish() - the voucher is cancelled again at once (voucherCancel.service, unchanged logic), and its
//              cancellation record now describes the NEW rows; one edit-history row is written.
// So after saving, the voucher is still CANCELLED and nothing counts. "Reactivate" (unchanged) brings
// the EDITED voucher back with its usual checks. Every row exists once: nothing is posted twice.
// Everything runs in the create controller's ONE transaction: any error rolls all of it back.
const S = require("./voucherCancel.service");

const { CONFIG, VoucherCancelError: Err, checkType } = S;
const NO_TABLE = (e) => e && (e.code === "ER_NO_SUCH_TABLE" || /no such table/i.test(e.message || ""));
const BAD_FIELD = (e) => e && (e.code === "ER_BAD_FIELD_ERROR" || /no such column/i.test(e.message || ""));
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const day = (v) => (v ? (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10) : null);

const maybe = async (conn, sql, params) => {
  try {
    const [rows] = await conn.query(sql, params);
    return rows;
  } catch (e) {
    if (NO_TABLE(e) || BAD_FIELD(e)) return [];
    throw e;
  }
};
const hasTable = async (conn, sql) => {
  try {
    await conn.query(sql);
    return true;
  } catch (e) {
    if (NO_TABLE(e) || BAD_FIELD(e)) return false;
    throw e;
  }
};

// the voucher's own bill (kept by id, so other vouchers' history that points to it stays valid)
const OWN_BILL = {
  SALES: { table: "sales_bill_references", key: "sale_id", refs: [["receipt_bill_references", "sales_bill_reference_id"], ["credit_note_bill_references", "sales_bill_reference_id"]] },
  PURCHASE: { table: "purchase_bill_references", key: "purchase_id", refs: [["payment_bill_references", "purchase_bill_reference_id"], ["debit_note_bill_references", "purchase_bill_reference_id"]] },
};
const STOCK_TYPES = ["SALES", "PURCHASE", "CREDIT_NOTE", "DEBIT_NOTE"];
// a new file is optional: without one the saved file stays
const FILE_COLUMNS = ["dispatch_doc_image", "bill_t_image", "attachment"];
// never changed by an edit
const KEEP_COLUMNS = ["created_by", "voucher_no", "voucher_type_id"];
// fields compared for the history
const COMPARE = ["party", "amount", "subtotal", "tax_total", "narration", "reference_no", "supplier_invoice_no", "original_sale_id", "original_purchase_id", "account_ledger_id", "sales_ledger_id", "purchase_ledger_id", "sales_return_ledger_id", "purchase_return_ledger_id"];

const fyOf = (s) => {
  const y = Number(String(s).slice(0, 4));
  const m = Number(String(s).slice(5, 7));
  return m >= 4 ? y : y - 1;
};
const isRealDate = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ""))) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

const lockVoucher = async (conn, type, id) => {
  const c = CONFIG[type];
  const [rows] = await conn.query(`SELECT * FROM ${c.table} WHERE id = ? FOR UPDATE`, [id]);
  if (!rows.length) throw new Err(404, `${c.label} voucher not found`, "NOT_FOUND");
  const [lt] = await conn.query(
    `SELECT * FROM ledger_transactions WHERE transaction_type = ? AND reference_id = ? ORDER BY id FOR UPDATE`, [type, id]);
  return { c, v: rows[0], lt };
};
const isCancelled = (c, v, lt) =>
  lt.some((r) => Number(r.is_cancelled) === 1) || (c.hasStatus && String(v.status || "").toUpperCase() === "CANCELLED");
const parse = (raw) => { try { return raw ? JSON.parse(raw) : null; } catch (_) { return null; } };

// why a voucher cannot be fully edited (null = it can)
const whyNot = (c, v, lt, live) => {
  if (!isCancelled(c, v, lt)) return { status: 409, code: "NOT_CANCELLED", message: `${c.label} ${v.voucher_no || `#${v.id}`} is not cancelled. Only cancelled vouchers can be edited.` };
  if (!live) return { status: 409, code: "OLD_CANCELLATION", message: "This voucher was cancelled with the old Cancel button (before Dec 2026). It cannot be edited; enter it again instead." };
  const d = parse(live.details_json) || {};
  if (String(live.source || "") !== "CRM" || d.fixed_by === "DV2") {
    return { status: 409, code: "OLD_CANCELLATION", message: "This voucher was cancelled with the old Cancel button (before Dec 2026). It cannot be edited; enter it again instead." };
  }
  return null;
};

const liveCancellation = async (conn, type, id, lock) =>
  (await maybe(conn,
    `SELECT * FROM voucher_cancellations WHERE voucher_type = ? AND voucher_id = ? AND live_flag = 1 ORDER BY id DESC LIMIT 1${lock ? " FOR UPDATE" : ""}`,
    [type, id]))[0] || null;

const needSetUp = async (conn) => {
  const vd1 = await hasTable(conn, "SELECT live_flag FROM voucher_cancellations WHERE 1 = 0");
  const ve1 = await hasTable(conn, "SELECT id FROM voucher_edit_history WHERE 1 = 0");
  if (!vd1) throw new Err(503, "Voucher reactivation is not set up yet: run sql/VD1_voucher_reactivate_delete.sql", "NOT_SET_UP");
  if (!ve1) throw new Err(503, "Editing cancelled vouchers is not set up yet: run sql/VE1_voucher_edit_history.sql", "NOT_SET_UP");
};

// ------------------------------------------------------------------ INSERT -> UPDATE (same columns)
// The create model's own INSERT of the header row is turned into an UPDATE of the existing row,
// so the column list and the values are exactly the create code's.
const splitTop = (s) => {
  const out = [];
  let depth = 0, cur = "", q = null;
  for (const ch of s) {
    if (q) { cur += ch; if (ch === q) q = null; continue; }
    if (ch === "'" || ch === '"' || ch === "`") { q = ch; cur += ch; continue; }
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
};
const insertToUpdate = (sql, params, table, id) => {
  const m = /INSERT\s+INTO\s+`?(\w+)`?\s*\(([\s\S]*?)\)\s*VALUES\s*\(([\s\S]*)\)\s*;?\s*$/i.exec(String(sql));
  if (!m || m[1] !== table) return null;
  const cols = splitTop(m[2]).map((x) => x.replace(/`/g, "").trim());
  const vals = splitTop(m[3]);
  if (cols.length !== vals.length) throw new Error(`voucherRepost: cannot read the ${table} insert`);
  const sets = [];
  const values = [];
  let p = 0;
  cols.forEach((col, i) => {
    const token = vals[i];
    let value;
    let raw = null;
    if (token === "?") value = (params || [])[p++];
    else raw = token; // a literal in the create SQL (e.g. NOW())
    if (KEEP_COLUMNS.includes(col)) return;
    if (FILE_COLUMNS.includes(col) && raw === null && (value === null || value === undefined || value === "")) return;
    if (raw !== null) sets.push(`${col} = ${raw}`);
    else { sets.push(`${col} = ?`); values.push(value === undefined ? null : value); }
  });
  return { sql: `UPDATE ${table} SET ${sets.join(", ")} WHERE id = ?`, values: [...values, id] };
};

// ------------------------------------------------------------------ begin (inside the create controller)
// req.voucherRepost = { type, id, reason, userId } is set by controllers/voucher/voucherRepost.controller.js
const begin = async (conn, req, type) => {
  const want = req && req.voucherRepost;
  if (!want) return null; // normal create: nothing changes
  try {
    return await beginEdit(conn, req, type, want);
  } catch (e) {
    want.error = e; // the edit controller answers with this error's status / code
    throw e;
  }
};

const beginEdit = async (conn, req, type, want) => {
  type = checkType(type);
  if (checkType(want.type) !== type) throw new Err(400, "Voucher type does not match", "BAD_TYPE");
  const id = Number(want.id);
  const why = String(want.reason || "").trim();
  if (why.length < 3) throw new Err(400, "Give the reason for the change (at least 3 characters)", "REASON_REQUIRED");
  await needSetUp(conn);

  let { c, v, lt } = await lockVoucher(conn, type, id);
  // NEW (31 Dec 2026): an ACTIVE voucher (EDIT_ACTIVE_VOUCHER) is edited in ONE step inside this
  // transaction: cancelled here (the normal cancellation and its checks), re-posted by the create
  // code, then reactivated in finish() (the normal reactivation and its checks: stock, bills).
  // Any failed check rolls everything back: the voucher stays exactly as it was.
  let activeEdit = false;
  if (!isCancelled(c, v, lt)) {
    if (!want.allowActive) {
      throw new Err(403, `${c.label} ${v.voucher_no || `#${id}`} is active. Editing an active voucher needs the EDIT_ACTIVE_VOUCHER permission.`, "NEEDS_EDIT_ACTIVE_VOUCHER");
    }
    const preDate = String((req.body || {})[c.date] || "").slice(0, 10);
    const curDate = day(v[c.date]);
    if (isRealDate(preDate) && curDate && fyOf(preDate) !== fyOf(curDate)) {
      throw new Err(400, `The date must stay in the voucher's financial year (${fyOf(curDate)}-${String(fyOf(curDate) + 1).slice(2)})`, "OTHER_YEAR");
    }
    // repost: the stock check happens on the NEW figures when the voucher is reactivated in finish()
    await S.cancelVoucher(conn, { type, id, reason: `Full edit: ${why}`.slice(0, 500), userId: want.userId, source: "CRM", repost: true });
    ({ c, v, lt } = await lockVoucher(conn, type, id));
    activeEdit = true;
    want.activeEdit = true; // the edit controller words its answer for an active voucher
  } else if (want.allowCancelled === false) {
    throw new Err(403, "Editing a cancelled voucher needs the EDIT_CANCELLED_VOUCHER permission.", "NEEDS_EDIT_CANCELLED_VOUCHER");
  }
  const live = await liveCancellation(conn, type, id, true);
  const no = whyNot(c, v, lt, live);
  if (no) throw new Err(no.status, no.message, no.code);

  // the new date: same financial year as the voucher number (the create code checks the voucher type range)
  const newDate = String((req.body || {})[c.date] || "").slice(0, 10);
  if (!isRealDate(newDate)) throw new Err(400, "The voucher date is missing or not a valid date", "BAD_DATE");
  const oldDate = day(v[c.date]);
  if (oldDate && fyOf(newDate) !== fyOf(oldDate)) {
    throw new Err(400, `The date must stay in the voucher's financial year (${fyOf(oldDate)}-${String(fyOf(oldDate) + 1).slice(2)})`, "OTHER_YEAR");
  }

  // full copy (history)
  const snapshot = { voucher: v, ledger_transactions: lt, children: {} };
  for (const ch of S.CHILDREN[type]) snapshot.children[ch.table] = await maybe(conn, `SELECT * FROM ${ch.table} WHERE ${ch.where}`, [id]);
  snapshot.stock_transactions = await maybe(conn, `SELECT * FROM stock_transactions WHERE reference_type = ? AND reference_id = ?`, [type, id]);
  if (type === "SALES") snapshot.adr_utilizations = await maybe(conn, `SELECT * FROM adr_utilizations WHERE sale_id = ?`, [id]);
  snapshot.cancellation = { id: Number(live.id), details: parse(live.details_json) };

  // the old rows go (they were cancelled: none of them counted). The voucher's own bill row stays
  // (by id) and gets the new figures in finish(), so other vouchers that point to it stay valid.
  const own = OWN_BILL[type];
  for (const ch of S.CHILDREN[type]) {
    if (own && ch.table === own.table) continue;
    try {
      await conn.query(`DELETE FROM ${ch.table} WHERE ${ch.where}`, [id]);
    } catch (e) {
      if (!NO_TABLE(e)) throw e;
    }
  }
  if (STOCK_TYPES.includes(type)) await conn.query(`DELETE FROM stock_transactions WHERE reference_type = ? AND reference_id = ?`, [type, id]);
  await conn.query(`DELETE FROM ledger_transactions WHERE transaction_type = ? AND reference_id = ?`, [type, id]);
  const oldBills = own ? await maybe(conn, `SELECT * FROM ${own.table} WHERE ${own.key} = ? ORDER BY id FOR UPDATE`, [id]) : [];

  const ctx = {
    type, id, c, live, reason: why, userId: want.userId, snapshot, oldBills, activeEdit, // CHANGED (31 Dec 2026): + activeEdit
    voucherData: { voucher_no: v.voucher_no, voucher_type_id: v.voucher_type_id, nextSequence: null },
    // the create model's header insert becomes an update of this voucher
    header: (createFn) => async (realConn, data) => {
      let done = false;
      const run = async (method, sql, params) => {
        if (!done) {
          const upd = insertToUpdate(sql, params, c.table, id);
          if (upd) {
            done = true;
            await realConn.query(upd.sql, upd.values);
            return [{ insertId: id, affectedRows: 1 }, undefined];
          }
        }
        return realConn[method](sql, params);
      };
      const proxy = new Proxy(realConn, {
        get(target, prop) {
          if (prop === "query") return (sql, params) => run("query", sql, params);
          if (prop === "execute") return (sql, params) => run(typeof target.execute === "function" ? "execute" : "query", sql, params);
          const val = target[prop];
          return typeof val === "function" ? val.bind(target) : val;
        },
      });
      await createFn(proxy, data);
      if (!done) throw new Error(`voucherRepost: the ${c.table} row was not written`);
      return id;
    },
    finish: async (realConn, postedId) => {
      try {
        return await finish(realConn, ctx, postedId);
      } catch (e) {
        want.error = e;
        throw e;
      }
    },
  };
  return ctx;
};

// ------------------------------------------------------------------ finish (just before the create controller commits)
const referenced = async (conn, own, billId) => {
  for (const [table, col] of own.refs) {
    const rows = await maybe(conn, `SELECT 1 AS x FROM ${table} WHERE ${col} = ? LIMIT 1`, [billId]);
    if (rows.length) return table;
  }
  return null;
};

const finish = async (conn, ctx, postedId) => {
  const { type, id, c, live } = ctx;
  if (Number(postedId) !== id) throw new Error("voucherRepost: posted id differs");

  // 1) own bill: the new figures go into the existing bill row (same id)
  const own = OWN_BILL[type];
  const billEffects = [];
  if (own) {
    const oldIds = ctx.oldBills.map((b) => Number(b.id));
    const [now] = await conn.query(`SELECT * FROM ${own.table} WHERE ${own.key} = ? ORDER BY id`, [id]);
    const fresh = now.filter((r) => !oldIds.includes(Number(r.id)));
    const olds = now.filter((r) => oldIds.includes(Number(r.id)));
    for (let i = 0; i < olds.length; i++) {
      const o = olds[i];
      const n = fresh[i];
      if (n) {
        const cols = Object.keys(n).filter((k) => !["id", own.key, "created_at", "updated_at"].includes(k));
        await conn.query(`UPDATE ${own.table} SET ${cols.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...cols.map((k) => n[k]), o.id]);
        await conn.query(`DELETE FROM ${own.table} WHERE id = ?`, [n.id]);
        billEffects.push({ id: Number(o.id), reference_no: n.reference_no, bill_amount: r2(n.bill_amount) });
      } else {
        const by = await referenced(conn, own, o.id);
        if (by) {
          throw new Err(409, `The edited voucher has no bill any more, but bill ${o.reference_no || `#${o.id}`} is used by other vouchers (${by}). Keep a party ledger that is maintained bill-by-bill.`, "BILL_IN_USE");
        }
        await conn.query(`DELETE FROM ${own.table} WHERE id = ?`, [o.id]);
        billEffects.push({ id: Number(o.id), removed: true });
      }
    }
  }

  // 2) status ACTIVE for a moment, so the normal cancellation can run on the new rows
  if (c.hasStatus) await conn.query(`UPDATE ${c.table} SET status = 'ACTIVE' WHERE id = ?`, [id]);

  // 3) cancelled again with the normal cancellation (its record = what Reactivate will restore).
  //    The existing record keeps its id, reason, who and when; only its details are renewed.
  await conn.query(`UPDATE voucher_cancellations SET live_flag = NULL WHERE id = ?`, [live.id]);
  const r = await S.cancelVoucher(conn, {
    type, id, reason: live.reason || ctx.reason, userId: live.cancelled_by || ctx.userId, source: live.source || "CRM", repost: true,
  });
  const [[fresh]] = await conn.query(`SELECT * FROM voucher_cancellations WHERE id = ?`, [r.cancellation_id]);
  await conn.query(`DELETE FROM voucher_cancellations WHERE id = ?`, [fresh.id]);
  await conn.query(
    `UPDATE voucher_cancellations SET live_flag = 1, details_json = ?, voucher_no = ?, voucher_date = ?, party_ledger_id = ?, amount = ? WHERE id = ?`,
    [fresh.details_json, fresh.voucher_no, fresh.voucher_date, fresh.party_ledger_id, fresh.amount, live.id]);

  // 4) history
  const [[after]] = await conn.query(`SELECT * FROM ${c.table} WHERE id = ?`, [id]);
  const before = ctx.snapshot.voucher;
  const pick = (row) => ({
    party: c.party ? row[c.party] ?? null : null,
    amount: r2(row[c.amount]),
    ...Object.fromEntries(COMPARE.filter((k) => !["party", "amount"].includes(k) && Object.prototype.hasOwnProperty.call(row, k)).map((k) => [k, row[k] ?? null])),
    date: day(row[c.date]),
  });
  const b = pick(before);
  const a = pick(after);
  const LABEL = { party: "Party ledger", amount: "Amount", date: "Voucher date", subtotal: "Sub total", tax_total: "Tax", narration: "Narration",
    reference_no: "Reference no.", supplier_invoice_no: "Supplier invoice no.", original_sale_id: "Original sale", original_purchase_id: "Original purchase",
    account_ledger_id: "Account ledger", sales_ledger_id: "Sales ledger", purchase_ledger_id: "Purchase ledger",
    sales_return_ledger_id: "Sales return ledger", purchase_return_ledger_id: "Purchase return ledger" };
  const changes = Object.keys({ ...b, ...a })
    .filter((k) => String(b[k] ?? "") !== String(a[k] ?? ""))
    .map((k) => ({ field: k, label: LABEL[k] || k, from: b[k] ?? null, to: a[k] ?? null }));
  const [ltAfter] = await conn.query(
    `SELECT ledger_id, entry_type, amount FROM ledger_transactions WHERE transaction_type = ? AND reference_id = ? ORDER BY id`, [type, id]);
  const childCount = {};
  for (const ch of S.CHILDREN[type]) {
    childCount[ch.table] = {
      before: (ctx.snapshot.children[ch.table] || []).length,
      after: (await maybe(conn, `SELECT COUNT(*) AS n FROM ${ch.table} WHERE ${ch.where}`, [id]))[0]?.n ?? 0,
    };
  }
  const effects = {
    kind: "FULL",
    amount_before: b.amount,
    amount_after: a.amount,
    ledger_before: ctx.snapshot.ledger_transactions.map((x) => ({ ledger_id: Number(x.ledger_id), entry_type: x.entry_type, amount: r2(x.amount) })),
    ledger_after: ltAfter.map((x) => ({ ledger_id: Number(x.ledger_id), entry_type: x.entry_type, amount: r2(x.amount) })),
    rows: childCount,
    bills: billEffects,
  };
  const [ins] = await conn.query(
    `INSERT INTO voucher_edit_history (voucher_type, voucher_id, voucher_no, cancellation_id, reason, changes_json, lines_json, effects_json, before_json, edited_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [type, id, before.voucher_no || null, live.id, ctx.reason.slice(0, 500), JSON.stringify(changes), JSON.stringify([]),
      JSON.stringify(effects), JSON.stringify(ctx.snapshot), ctx.userId || null]);
  ctx.result = { edit_id: ins.insertId, changes, effects };

  // NEW (31 Dec 2026): an ACTIVE voucher is reactivated at once with the new figures (the normal
  // reactivation: stock and bill checks on the new figures; a failure rolls the whole edit back)
  if (ctx.activeEdit) {
    await S.reactivateVoucher(conn, { type, id, reason: `Full edit: ${ctx.reason}`.slice(0, 500), userId: ctx.userId });
    effects.active_edit = true;
    await conn.query(`UPDATE voucher_edit_history SET effects_json = ? WHERE id = ?`, [JSON.stringify(effects), ins.insertId]);
    ctx.result.still_cancelled = false;
  } else {
    ctx.result.still_cancelled = true;
  }
  return ctx.result;
};

// ------------------------------------------------------------------ data to fill the create screen in edit mode
const rowsOf = (conn, sql, params) => maybe(conn, sql, params);

const loadForEdit = async (conn, rawType, id, { allowActive = false, allowCancelled = true } = {}) => { // CHANGED (31 Dec 2026): + options
  const type = checkType(rawType);
  const c = CONFIG[type];
  const [hv] = await conn.query(`SELECT * FROM ${c.table} WHERE id = ?`, [id]);
  if (!hv.length) throw new Err(404, `${c.label} voucher not found`, "NOT_FOUND");
  const v = hv[0];
  const [lt] = await conn.query(`SELECT id, is_cancelled FROM ledger_transactions WHERE transaction_type = ? AND reference_id = ?`, [type, id]);
  const setUp = (await hasTable(conn, "SELECT live_flag FROM voucher_cancellations WHERE 1 = 0"))
    && (await hasTable(conn, "SELECT id FROM voucher_edit_history WHERE 1 = 0"));
  const live = setUp ? await liveCancellation(conn, type, id, false) : null;
  let no = setUp ? whyNot(c, v, lt, live) : { message: "Editing cancelled vouchers is not set up yet: run sql/VE1_voucher_edit_history.sql." };
  // NEW (31 Dec 2026): an active voucher can be edited with EDIT_ACTIVE_VOUCHER (one step: posts the new figures)
  const activeNow = !isCancelled(c, v, lt);
  if (setUp && activeNow) {
    no = !lt.length ? { message: "This voucher has no posted ledger entries." }
      : allowActive ? null : { message: "Editing an active voucher needs the EDIT_ACTIVE_VOUCHER permission." };
  } else if (setUp && !activeNow && !allowCancelled) {
    no = { message: "Editing a cancelled voucher needs the EDIT_CANCELLED_VOUCHER permission." };
  }

  const header = { ...v };
  for (const k of Object.keys(header)) if (header[k] instanceof Date) header[k] = day(header[k]);
  if (header[c.date]) header[c.date] = day(header[c.date]);
  const out = {
    voucher_type: type, voucher_label: c.label, voucher_id: Number(id), voucher_no: v.voucher_no || null,
    voucher_type_id: v.voucher_type_id ? Number(v.voucher_type_id) : null, voucher_date: day(v[c.date]), amount: r2(v[c.amount]),
    is_cancelled: isCancelled(c, v, lt), can_edit: !no, problem: no ? no.message : null, header,
    is_active_edit: activeNow, // NEW (31 Dec 2026): saving posts the new figures at once
  };

  if (type === "SALES") {
    const items = await rowsOf(conn, `SELECT * FROM sales_items WHERE sale_id = ? ORDER BY id`, [id]);
    const adr = await rowsOf(conn,
      `SELECT sales_item_id, request_id, request_item_id, qty, discount_amount FROM adr_utilizations WHERE sale_id = ? ORDER BY id DESC`, [id]);
    out.items = items.map((it) => {
      const u = adr.find((a) => Number(a.sales_item_id) === Number(it.id));
      const perUnit = u && Number(u.qty) > 0 ? r2(Number(u.discount_amount) / Number(u.qty)) : 0;
      return { ...it, adr_request_item_id: u ? Number(u.request_item_id) : null, adr_discount_per_unit: perUnit };
    });
    out.extra_ledgers = await rowsOf(conn, `SELECT ledger_id, amount, operation, comments FROM sales_extra_ledgers WHERE sale_id = ? ORDER BY id`, [id]);
    out.own_bills = await rowsOf(conn, `SELECT id, reference_type, reference_no, bill_amount, due_date FROM sales_bill_references WHERE sale_id = ? ORDER BY id`, [id]);
  } else if (type === "PURCHASE") {
    out.items = await rowsOf(conn,
      `SELECT pi.*, pib.remind_expiry, pib.remind_date FROM purchase_items pi
         LEFT JOIN purchase_item_batches pib ON pib.purchase_item_id = pi.id WHERE pi.purchase_id = ? ORDER BY pi.id`, [id]);
    out.own_bills = await rowsOf(conn, `SELECT id, reference_type, reference_no, bill_amount, due_date FROM purchase_bill_references WHERE purchase_id = ? ORDER BY id`, [id]);
    // NEW (1 Jan 2027, Package 12): Extra Ledger rows ([] without sql/PX1)
    out.extra_ledgers = await rowsOf(conn, `SELECT ledger_id, amount, operation, comments FROM purchase_extra_ledgers WHERE purchase_id = ? ORDER BY id`, [id]);
  } else if (type === "CREDIT_NOTE") {
    out.items = await rowsOf(conn, `SELECT * FROM credit_note_items WHERE credit_note_id = ? ORDER BY id`, [id]);
    // NEW (1 Jan 2027, Package 10): Extra Ledger rows ([] without sql/CNX1)
    out.extra_ledgers = await rowsOf(conn, `SELECT ledger_id, amount, operation, comments FROM credit_note_extra_ledgers WHERE credit_note_id = ? ORDER BY id`, [id]);
    out.bill_references = await rowsOf(conn,
      // CHANGED (31 Dec 2026): r.* -> also reference_type / reference_no / due_date (On Account rows) when CN1 is run
      `SELECT r.*, b.reference_no AS bill_no, b.bill_amount AS original_amount, b.pending_amount, s.sales_date AS bill_date
         FROM credit_note_bill_references r LEFT JOIN sales_bill_references b ON b.id = r.sales_bill_reference_id
         LEFT JOIN sales s ON s.id = b.sale_id WHERE r.credit_note_id = ? ORDER BY r.id`, [id]);
    if (v.original_sale_id) {
      out.original_sale = (await rowsOf(conn, `SELECT id, voucher_no, reference_no, sales_date, total_amount FROM sales WHERE id = ?`, [v.original_sale_id]))[0] || null;
    }
  } else if (type === "DEBIT_NOTE") {
    out.items = await rowsOf(conn, `SELECT * FROM debit_note_items WHERE debit_note_id = ? ORDER BY id`, [id]);
    // NEW (1 Jan 2027, Package 12): Extra Ledger rows ([] without sql/PX1)
    out.extra_ledgers = await rowsOf(conn, `SELECT ledger_id, amount, operation, comments FROM debit_note_extra_ledgers WHERE debit_note_id = ? ORDER BY id`, [id]);
    out.bill_references = await rowsOf(conn,
      `SELECT r.purchase_bill_reference_id, r.amount, b.reference_no AS bill_no, b.bill_amount AS original_amount, b.pending_amount
         FROM debit_note_bill_references r LEFT JOIN purchase_bill_references b ON b.id = r.purchase_bill_reference_id
        WHERE r.debit_note_id = ? ORDER BY r.id`, [id]);
  } else if (type === "RECEIPT" || type === "PAYMENT") {
    const R = type === "RECEIPT"
      ? { e: "receipt_entries", fk: "receipt_id", b: "receipt_bill_references", be: "receipt_entry_id", bill: "sales_bill_reference_id", bt: "sales_bill_references" }
      : { e: "payment_entries", fk: "payment_id", b: "payment_bill_references", be: "payment_entry_id", bill: "purchase_bill_reference_id", bt: "purchase_bill_references" };
    const entries = await rowsOf(conn, `SELECT * FROM ${R.e} WHERE ${R.fk} = ? ORDER BY id`, [id]);
    const refs = await rowsOf(conn,
      `SELECT r.*, b.pending_amount AS bill_pending_amount, b.bill_amount AS bill_amount FROM ${R.b} r
         LEFT JOIN ${R.bt} b ON b.id = r.${R.bill} WHERE r.${R.fk} = ? ORDER BY r.id`, [id]);
    out.entries = entries.map((e) => ({ ...e, bill_references: refs.filter((x) => Number(x[R.be]) === Number(e.id)) }));
  } else if (type === "JOURNAL") {
    const entries = await rowsOf(conn, `SELECT * FROM journal_entries WHERE journal_id = ? ORDER BY id`, [id]);
    const refs = await rowsOf(conn,
      `SELECT jbr.* FROM journal_bill_references jbr INNER JOIN journal_entries je ON je.id = jbr.journal_entry_id WHERE je.journal_id = ? ORDER BY jbr.id`, [id]);
    out.entries = entries.map((e) => ({ ...e, bill_references: refs.filter((x) => Number(x.journal_entry_id) === Number(e.id)) }));
  } else if (type === "CONTRA") {
    out.entries = await rowsOf(conn, `SELECT * FROM contra_entries WHERE contra_id = ? ORDER BY id`, [id]);
  }
  for (const k of ["items", "entries", "own_bills", "bill_references"]) {
    if (!out[k]) continue;
    out[k] = out[k].map((row) => {
      const x = { ...row };
      for (const f of Object.keys(x)) if (x[f] instanceof Date) x[f] = day(x[f]);
      for (const f of ["due_date", "mfg_date", "expiry_date", "remind_date", "bill_date"]) if (x[f]) x[f] = day(x[f]);
      if (Array.isArray(x.bill_references)) {
        x.bill_references = x.bill_references.map((br) => ({ ...br, due_date: br.due_date ? day(br.due_date) : null }));
      }
      return x;
    });
  }
  return out;
};

module.exports = { begin, loadForEdit, _insertToUpdate: insertToUpdate, _fyOf: fyOf };

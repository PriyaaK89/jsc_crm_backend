// models/incentive/management/source.model.js — NEW (Incentive Management, Dec 2026)
// READ-ONLY queries on existing tables for the Incentive Management target types that Batch 1 does not cover.
// Nothing here writes to any existing table. Every function returns the individual source rows
// (same row shape as models/incentive/incentiveSource.model.js), so each amount can be traced
// back to its vouchers, visits, demos, bookings or allocations (incentive_calc_sources).
//
// Column names are the ones your code already uses (verified in your 12 Dec sources):
//   receipt_bill_references(receipt_id, sales_bill_reference_id, reference_type, reference_amount, dr_cr)
//   sales_bill_references(sale_id, bill_amount, due_date)   demo_requests / demo_results(demo_id, result_date)
//   beat_weekly_plans(user_id, status) / beat_plan_days(plan_id, plan_date, beat_id, amend_status) / beat_parties(beat_id, customer_id)
//   transaction_approvals(transaction_type, status, created_by, approved_at)   distributors(created_by, created_at, approving_date)
const C = require("../../../services/incentive/incentiveConstants");
const V = require("../../../services/incentive/management/constants");
const P = require("../../../services/incentive/periodService");

const num = (v) => Number(v) || 0;
const row = (type, r, value, sign = 1, note = null) => ({
  source_type: type, source_id: Number(r.id), source_date: r.d ? String(r.d).slice(0, 10) : null,
  employee_id: r.emp === null || r.emp === undefined ? null : Number(r.emp), value: num(value), sign, note: note ? String(note).slice(0, 255) : null,
});
const VC = require("../../../utils/voucherCancel"); // NEW (Dec 2026)
// CHANGED (Dec 2026): + the receipt is not cancelled (no new parameter)
const NOT_BOUNCED = `NOT EXISTS (SELECT 1 FROM abs_payments ap WHERE ap.receipt_id = r.id AND ap.status = ?) AND ${VC.active("RECEIPT", "r.id")}`;

// Calculation detail (View): voucher / booking / party reference for each stored source row.
// Read-only, and only columns the source queries in this file and incentiveSource.model.js
// already use. Types without a verified reference column show their id only.
const sourceReferences = async (conn, sources) => {
  const ids = (types) => [...new Set(sources.filter((s) => types.includes(s.source_type)).map((s) => Number(s.source_id)))];
  const refs = new Map(); // "TYPE:id" -> { reference, party }
  const put = (types, rows, mk) => rows.forEach((r) => types.forEach((t) => refs.set(`${t}:${Number(r.id)}`, mk(r))));
  const q = async (types, sql) => { const list = ids(types); if (!list.length) return []; const [rows] = await conn.query(sql, [list]); return rows; };
  put(["SALE", "APPROVED_ORDER"], await q(["SALE", "APPROVED_ORDER"], "SELECT s.id, s.voucher_no FROM sales s WHERE s.id IN (?)"), (r) => ({ reference: r.voucher_no, party: null }));
  put(["CREDIT_NOTE"], await q(["CREDIT_NOTE"], "SELECT cn.id, cn.voucher_no, l.ledger_name FROM credit_notes cn LEFT JOIN ledgers l ON l.id = cn.customer_ledger_id WHERE cn.id IN (?)"), (r) => ({ reference: r.voucher_no, party: r.ledger_name }));
  put(["RECEIPT"], await q(["RECEIPT"], "SELECT r.id, r.voucher_no FROM receipts r WHERE r.id IN (?)"), (r) => ({ reference: r.voucher_no, party: null }));
  put(["RECEIPT_ALLOCATION"], await q(["RECEIPT_ALLOCATION"], "SELECT rbr.id, r.voucher_no FROM receipt_bill_references rbr INNER JOIN receipts r ON r.id = rbr.receipt_id WHERE rbr.id IN (?)"), (r) => ({ reference: r.voucher_no, party: null }));
  put(["ABS_BOOKING"], await q(["ABS_BOOKING"], "SELECT b.id, b.booking_no FROM abs_bookings b WHERE b.id IN (?)"), (r) => ({ reference: r.booking_no, party: null }));
  put(["LEDGER"], await q(["LEDGER"], "SELECT l.id, l.ledger_name FROM ledgers l WHERE l.id IN (?)"), (r) => ({ reference: null, party: r.ledger_name }));
  return sources.map((s) => ({ ...s, ...(refs.get(`${s.source_type}:${Number(s.source_id)}`) || { reference: null, party: null }) }));
};

// ---------------------------------------------------------------- visits (decisions 19, B3, 25)
// Counts VERIFIED visits (decision B3), one per party per IST day (Batch 1 rule), with the optional
// filters of a scheme: visit type, purpose, outcome, minimum duration, location, max per party.
// Every optional filter applies ONLY when it is configured (decision 25 / point 7).
const visitRows = async (conn, { employeeIds, start, end, sessionOffset, visitTypes = [], purposes = [], outcomes = [], minDurationSeconds = null, requireLocation = false, maxPerParty = null }) => {
  const [rows] = await conn.query(
    `SELECT v.id, v.user_id AS emp, v.customer_id, v.created_at, v.visit_type, v.visit_purpose, v.visit_outcome,
            v.verification_status, v.visit_duration_seconds, v.latitude, v.longitude
       FROM visits v
      WHERE v.user_id IN (?)
        AND v.created_at >= ? AND v.created_at < ?
      ORDER BY v.created_at, v.id`,
    [employeeIds, P.istDayStartInSession(start, sessionOffset), P.istDayEndInSession(end, sessionOffset)]
  );
  const counted = [];
  const excluded = {};
  const seenDay = new Set();
  const perParty = new Map();
  const skip = (why) => { excluded[why] = (excluded[why] || 0) + 1; };
  rows.forEach((v) => {
    const day = P.sessionTsToIstDate(v.created_at, sessionOffset);
    if (!C.VISIT_DEFAULT_STATUSES.includes(v.verification_status)) return skip(`status ${v.verification_status}`);
    if (visitTypes.length && !visitTypes.includes(v.visit_type)) return skip("visit type");
    if (purposes.length && !purposes.includes(v.visit_purpose)) return skip("purpose");
    if (outcomes.length && !outcomes.includes(v.visit_outcome)) return skip("outcome");
    if (minDurationSeconds !== null) {
      if (v.visit_duration_seconds === null || v.visit_duration_seconds === undefined) return skip("no duration recorded");
      if (Number(v.visit_duration_seconds) < minDurationSeconds) return skip("shorter than the minimum");
    }
    if (requireLocation && (v.latitude === null || v.longitude === null || v.latitude === undefined)) return skip("no location");
    if (v.customer_id !== null && v.customer_id !== undefined) {
      const key = `${v.emp}|${v.customer_id}|${day}`;
      if (seenDay.has(key)) return skip("same party, same day");
      seenDay.add(key);
      if (maxPerParty !== null) {
        const pk = `${v.emp}|${v.customer_id}`;
        const nOf = (perParty.get(pk) || 0) + 1;
        perParty.set(pk, nOf);
        if (nOf > maxPerParty) return skip("over the per-party limit");
      }
    }
    counted.push(row("VISIT", { id: v.id, d: day, emp: v.emp }, 1, 1, `${v.visit_type || "visit"} · ${v.visit_purpose || ""} · ${v.visit_outcome || ""}`));
  });
  return { rows: counted, excluded, total_found: rows.length };
};

// ---------------------------------------------------------------- sales of chosen crops (decision 8)
// Same attribution and status as Batch 1 sales (B1, B1a): COALESCE(assign, employee_under), ACTIVE,
// pre-tax line amount (sales_items.amount) or billed quantity, matched through stock_items.crop_id.
const salesItemRows = async (conn, { employeeIds, start, end, basis = "AMOUNT", itemIds = [], cropIds = [] }) => {
  const where = [];
  const params = [C.SALE_COUNTED_STATUS, employeeIds, start, end];
  if (itemIds.length) { where.push("si.stock_item_id IN (?)"); params.push(itemIds); }
  if (cropIds.length) { where.push("st.crop_id IN (?)"); params.push(cropIds); }
  const valueCol = basis === "QUANTITY" ? "si.billed_qty" : "si.amount";
  const [rows] = await conn.query(
    `SELECT s.id, s.sales_date AS d, COALESCE(s.assign_employee_id, s.employee_under_id) AS emp, SUM(${valueCol}) AS v,
            COUNT(DISTINCT st.unit_id) AS units
       FROM sales s
       INNER JOIN sales_items si ON si.sale_id = s.id
       INNER JOIN stock_items st ON st.id = si.stock_item_id
      WHERE s.status = ?
        AND COALESCE(s.assign_employee_id, s.employee_under_id) IN (?)
        AND s.sales_date >= ? AND s.sales_date <= ?
        ${where.length ? `AND ${where.join(" AND ")}` : ""}
      GROUP BY s.id, s.sales_date, s.assign_employee_id, s.employee_under_id
      ORDER BY s.sales_date, s.id`,
    params
  );
  return rows.map((r) => row("SALE", r, r.v, 1, basis === "QUANTITY" ? "billed quantity of mapped items" : (cropIds.length ? "item amount (pre-tax) of mapped crops" : "item amount (pre-tax) of mapped items")));
};

// distinct units of the mapped items (Quantity-Wise warning: different units are added as they are)
const distinctUnits = async (conn, itemIds) => {
  if (!itemIds.length) return 0;
  const [rows] = await conn.query("SELECT COUNT(DISTINCT unit_id) AS n FROM stock_items WHERE id IN (?)", [itemIds]);
  return num(rows[0] && rows[0].n);
};

// ---------------------------------------------------------------- credit notes: Exclude returns / Exclude credit notes
// ISOLATED RULE (decisions 41, 46). Confirmed on your data 12 Dec (R2-R5): every ACTIVE credit
// note line has return_qty > 0, every note's subtotal equals the sum of its lines, no note is
// without lines, and every note posted a SALES_RETURN stock movement.
//   mode "returns"  -> only credit-note LINES with return_qty > 0 (the returned goods)
//   mode "all"      -> every ACTIVE credit note (its pre-tax subtotal, or its lines for item rules)
// Both boxes ticked -> "all": each note is deducted ONCE (one row per credit note id).
// Attribution = Batch 1 decision B1a. Pre-tax amounts only; nothing is divided for GST.
const CN_EMPLOYEE = "COALESCE(cn.assign_employee_id, cn.employee_under_id, s.assign_employee_id, s.employee_under_id)";
const creditNoteDeductions = async (conn, { employeeIds, start, end, mode, basis = "AMOUNT", itemIds = [], cropIds = [], categoryIds = [] }) => {
  if (!["returns", "all"].includes(mode)) return [];
  const lineFiltered = mode === "returns" || itemIds.length || cropIds.length || categoryIds.length || basis === "QUANTITY";
  if (!lineFiltered) {
    const [rows] = await conn.query(
      `SELECT cn.id, cn.credit_note_date AS d, ${CN_EMPLOYEE} AS emp, cn.subtotal AS v
         FROM credit_notes cn
         LEFT JOIN sales s ON s.id = cn.original_sale_id
        WHERE cn.status = ? AND ${CN_EMPLOYEE} IN (?)
          AND cn.credit_note_date >= ? AND cn.credit_note_date <= ?
        ORDER BY cn.credit_note_date, cn.id`,
      [C.SALE_COUNTED_STATUS, employeeIds, start, end]
    );
    return rows.map((r) => row("CREDIT_NOTE", r, r.v, -1, "credit note subtotal (pre-tax)"));
  }
  const where = [];
  const params = [C.SALE_COUNTED_STATUS, employeeIds, start, end];
  if (mode === "returns") where.push("ci.return_qty > 0");
  if (itemIds.length) { where.push("ci.stock_item_id IN (?)"); params.push(itemIds); }
  if (cropIds.length) { where.push("st.crop_id IN (?)"); params.push(cropIds); }
  if (categoryIds.length) { where.push("st.stock_category_id IN (?)"); params.push(categoryIds); }
  const valueCol = basis === "QUANTITY" ? "ci.return_qty" : "ci.amount";
  const [rows] = await conn.query(
    `SELECT cn.id, cn.credit_note_date AS d, ${CN_EMPLOYEE} AS emp, SUM(${valueCol}) AS v
       FROM credit_notes cn
       LEFT JOIN sales s ON s.id = cn.original_sale_id
       INNER JOIN credit_note_items ci ON ci.credit_note_id = cn.id
       INNER JOIN stock_items st ON st.id = ci.stock_item_id
      WHERE cn.status = ? AND ${CN_EMPLOYEE} IN (?)
        AND cn.credit_note_date >= ? AND cn.credit_note_date <= ?
        ${where.length ? `AND ${where.join(" AND ")}` : ""}
      GROUP BY cn.id, cn.credit_note_date, cn.assign_employee_id, cn.employee_under_id, s.assign_employee_id, s.employee_under_id
      ORDER BY cn.credit_note_date, cn.id`,
    params
  );
  const what = mode === "returns" ? "returned lines" : "credit note lines";
  return rows.map((r) => row("CREDIT_NOTE", r, r.v, -1, `${what} (pre-tax)${basis === "QUANTITY" ? " quantity" : ""}`));
};
// which mode the two boxes give (independent boxes; both = all, once)
const deductionMode = (exclusions = []) => (exclusions.includes("creditnotes") ? "all" : exclusions.includes("returns") ? "returns" : null);

// ---------------------------------------------------------------- overdue payment recovery (confirmed rules)
// Counts AGST REF, Cr allocations linked to a bill, received in the period, where the bill's OWN
// due date (sales_bill_references.due_date) was before the receipt date, on ACTIVE sales; credited
// to receipts.employee_under_id with the bounced-ABS exclusion (as Collection). ADVANCE, NEW REF,
// ON ACCOUNT, credit notes and journals never count. Each allocation counts once. A bill's
// allocations count only up to its bill_amount (oldest first); the excess is reported.
const overdueRecoveryRows = async (conn, { employeeIds, start, end }) => {
  const [rows] = await conn.query(
    `SELECT rbr.id, r.receipt_date AS d, r.employee_under_id AS emp, rbr.reference_amount AS v,
            rbr.sales_bill_reference_id AS bill_id, sbr.bill_amount, sbr.due_date, r.voucher_no
       FROM receipt_bill_references rbr
       INNER JOIN receipts r ON r.id = rbr.receipt_id
       INNER JOIN sales_bill_references sbr ON sbr.id = rbr.sales_bill_reference_id
       INNER JOIN sales s ON s.id = sbr.sale_id
      WHERE rbr.reference_type = ? AND rbr.dr_cr = ? AND rbr.sales_bill_reference_id IS NOT NULL
        AND r.employee_under_id IN (?)
        AND r.receipt_date >= ? AND r.receipt_date <= ?
        AND sbr.due_date IS NOT NULL AND sbr.due_date < r.receipt_date
        AND s.status = ?
        AND ${NOT_BOUNCED}
      ORDER BY r.receipt_date, rbr.id`,
    [V.OVERDUE_REFERENCE_TYPE, V.OVERDUE_DR_CR, employeeIds, start, end, C.SALE_COUNTED_STATUS, C.ABS_PAYMENT_BOUNCED_STATUS]
  );
  if (!rows.length) return { rows: [], warnings: [] };
  // earlier allocations of the same bills (any date up to the period end) for the bill-amount cap
  const billIds = [...new Set(rows.map((r) => Number(r.bill_id)))];
  const [all] = await conn.query(
    `SELECT rbr.id, rbr.sales_bill_reference_id AS bill_id, rbr.reference_amount AS v, r.receipt_date AS d
       FROM receipt_bill_references rbr
       INNER JOIN receipts r ON r.id = rbr.receipt_id
      WHERE rbr.reference_type = ? AND rbr.dr_cr = ? AND rbr.sales_bill_reference_id IN (?)
        AND r.receipt_date <= ?
        AND ${VC.active("RECEIPT", "r.id")}
      ORDER BY r.receipt_date, rbr.id`,
    [V.OVERDUE_REFERENCE_TYPE, V.OVERDUE_DR_CR, billIds, end]
  );
  const allowed = new Map(); // allocation id -> countable amount
  const running = new Map();
  for (const a of all) {
    const bill = rows.find((r) => Number(r.bill_id) === Number(a.bill_id));
    const cap = bill ? num(bill.bill_amount) : Infinity;
    const before = running.get(Number(a.bill_id)) || 0;
    const ok = Math.max(0, Math.min(num(a.v), cap - before));
    running.set(Number(a.bill_id), before + num(a.v));
    allowed.set(Number(a.id), ok);
  }
  const warnings = [];
  const out = rows.map((r) => {
    const ok = allowed.has(Number(r.id)) ? allowed.get(Number(r.id)) : num(r.v);
    if (ok < num(r.v)) warnings.push(`Bill ${r.bill_id} is over-allocated: allocation ${r.id} (${r.voucher_no || "receipt"}) counted ${ok} of ${num(r.v)} (bill amount ${num(r.bill_amount)}).`);
    return row("RECEIPT_ALLOCATION", r, ok, 1, `AGST REF on bill ${r.bill_id}, due ${String(r.due_date).slice(0, 10)}`);
  });
  return { rows: out, warnings };
};

// ---------------------------------------------------------------- field demonstrations (decision 20)
// COMPLETED demo_requests, credited to field_officer_id, dated by the LATEST demo_results.result_date.
// A completed demo without any result has no date and is not counted.
const demoRows = async (conn, { employeeIds, start, end }) => {
  const [rows] = await conn.query(
    `SELECT d.id, d.field_officer_id AS emp, MAX(r.result_date) AS d
       FROM demo_requests d
       INNER JOIN demo_results r ON r.demo_id = d.id
      WHERE d.status = ? AND d.field_officer_id IN (?)
      GROUP BY d.id, d.field_officer_id
     HAVING MAX(r.result_date) >= ? AND MAX(r.result_date) <= ?
      ORDER BY d.id`,
    [V.DEMO_COUNTED_STATUS, employeeIds, start, end]
  );
  return rows.map((r) => row("DEMO", r, 1, 1, "completed demonstration (latest result date)"));
};

// ---------------------------------------------------------------- beat plan achievement (decision 22)
// Same matching as the Beat Report: approved weekly plans (and approved amendments), parties of each
// planned day's beat, visited when the plan's employee has a visit (not NOT_VERIFIED) to that party on
// that IST date. Returns planned and visited party-days; one source row per planned party-day.
const beatPlanRows = async (conn, { employeeIds, start, end, sessionOffset }) => {
  const [days] = await conn.query(
    `SELECT d.id AS day_id, p.user_id AS emp, DATE_FORMAT(d.plan_date, '%Y-%m-%d') AS plan_date, bp.customer_id
       FROM beat_plan_days d
       INNER JOIN beat_weekly_plans p ON p.id = d.plan_id
       INNER JOIN beat_parties bp ON bp.beat_id = d.beat_id
      WHERE p.status = 'APPROVED' AND (d.amend_status IS NULL OR d.amend_status = 'APPROVED')
        AND p.user_id IN (?)
        AND d.plan_date >= ? AND d.plan_date <= ?
      ORDER BY d.plan_date, d.id`,
    [employeeIds, start, end]
  );
  if (!days.length) return { planned: 0, visited: 0, rows: [] };
  const [visits] = await conn.query(
    `SELECT v.user_id AS emp, v.customer_id, v.created_at
       FROM visits v
      WHERE v.user_id IN (?) AND v.verification_status <> 'NOT_VERIFIED'
        AND v.created_at >= ? AND v.created_at < ?`,
    [employeeIds, P.istDayStartInSession(start, sessionOffset), P.istDayEndInSession(end, sessionOffset)]
  );
  const done = new Set(visits.map((v) => `${v.emp}|${v.customer_id}|${P.sessionTsToIstDate(v.created_at, sessionOffset)}`));
  const seen = new Set();
  const out = [];
  let visited = 0;
  for (const d of days) {
    const key = `${d.emp}|${d.customer_id}|${d.plan_date}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const ok = done.has(key);
    if (ok) visited += 1;
    out.push(row("BEAT_PARTY", { id: d.day_id, d: d.plan_date, emp: d.emp }, ok ? 1 : 0, 1, `party ${d.customer_id} ${ok ? "visited" : "not visited"} on plan date`));
  }
  return { planned: out.length, visited, rows: out };
};

// ---------------------------------------------------------------- order booking (decision table)
// transaction_approvals of type SALES with status APPROVED, by created_by, dated approved_at (IST day).
const approvedOrderRows = async (conn, { employeeIds, start, end, sessionOffset }) => {
  const [rows] = await conn.query(
    `SELECT t.id, t.created_by AS emp, t.approved_at, t.order_no
       FROM transaction_approvals t
      WHERE t.transaction_type = ? AND t.status = ? AND t.created_by IN (?)
        AND t.approved_at >= ? AND t.approved_at < ?
      ORDER BY t.approved_at, t.id`,
    [V.ORDER_TRANSACTION_TYPE, V.ORDER_COUNTED_STATUS, employeeIds, P.istDayStartInSession(start, sessionOffset), P.istDayEndInSession(end, sessionOffset)]
  );
  return rows.map((r) => row("APPROVED_ORDER", { id: r.id, d: P.sessionTsToIstDate(r.approved_at, sessionOffset), emp: r.emp }, 1, 1, `approved order ${r.order_no || r.id}`));
};

// ---------------------------------------------------------------- distributors by stage (decision 16)
// Created = distributors.created_at; Approved = distributors.approving_date; credited to created_by.
const distributorStageRows = async (conn, { employeeIds, start, end, sessionOffset, stages = [] }) => {
  const out = [];
  if (stages.includes("CREATED")) {
    const [rows] = await conn.query(
      `SELECT d.id, d.created_by AS emp, d.created_at FROM distributors d
        WHERE d.created_by IN (?) AND d.created_at >= ? AND d.created_at < ? ORDER BY d.created_at, d.id`,
      [employeeIds, P.istDayStartInSession(start, sessionOffset), P.istDayEndInSession(end, sessionOffset)]
    );
    rows.forEach((r) => out.push(row("DISTRIBUTOR", { id: r.id, d: P.sessionTsToIstDate(r.created_at, sessionOffset), emp: r.emp }, 1, 1, "Distributor Created")));
  }
  if (stages.includes("APPROVED")) {
    const [rows] = await conn.query(
      `SELECT d.id, d.created_by AS emp, d.approving_date AS d FROM distributors d
        WHERE d.created_by IN (?) AND d.approving_date >= ? AND d.approving_date <= ? ORDER BY d.approving_date, d.id`,
      [employeeIds, start, end]
    );
    // a distributor created AND approved in the period counts once when both stages are ticked
    rows.forEach((r) => { if (!out.some((o) => o.source_id === Number(r.id))) out.push(row("DISTRIBUTOR", r, 1, 1, "Distributor Approved")); });
  }
  return out;
};

// ---------------------------------------------------------------- ABS bookings (decision B4; crop via stock_items.crop_id)
// basis: count (bookings), packets (booked item quantity), amount (item amount). Deleted bookings never count.
const absRows = async (conn, { employeeIds, start, end, statuses = C.ABS_DEFAULT_STATUSES, cropIds = [], itemIds = [], basis = "count" }) => {
  const where = ["b.is_deleted = 0", "b.status IN (?)", "b.booked_by IN (?)", "b.booking_date >= ?", "b.booking_date <= ?"];
  const params = [statuses, employeeIds, start, end];
  const itemFilter = cropIds.length || itemIds.length;
  if (basis === "count" && !itemFilter) {
    const [rows] = await conn.query(
      `SELECT b.id, b.booking_date AS d, b.booked_by AS emp, b.booking_no, b.status FROM abs_bookings b
        WHERE ${where.join(" AND ")} ORDER BY b.booking_date, b.id`,
      params
    );
    return rows.map((r) => row("ABS_BOOKING", r, 1, 1, `${r.booking_no} · ${r.status}`));
  }
  if (cropIds.length) { where.push("st.crop_id IN (?)"); params.push(cropIds); }
  if (itemIds.length) { where.push("i.stock_item_id IN (?)"); params.push(itemIds); }
  const valueCol = basis === "packets" ? "i.qty" : basis === "amount" ? "i.amount" : "1";
  const [rows] = await conn.query(
    `SELECT b.id, b.booking_date AS d, b.booked_by AS emp, b.booking_no, SUM(${valueCol}) AS v
       FROM abs_bookings b
       INNER JOIN abs_booking_items i ON i.booking_id = b.id
       INNER JOIN stock_items st ON st.id = i.stock_item_id
      WHERE ${where.join(" AND ")}
      GROUP BY b.id, b.booking_date, b.booked_by, b.booking_no
      ORDER BY b.booking_date, b.id`,
    params
  );
  return rows.map((r) => row("ABS_BOOKING", r, basis === "count" ? 1 : r.v, 1, `${r.booking_no} ${basis === "packets" ? "packets" : basis === "amount" ? "item amount" : "booking"}`));
};

module.exports = {
  visitRows, salesItemRows, distinctUnits, creditNoteDeductions, deductionMode, overdueRecoveryRows, demoRows,
  beatPlanRows, approvedOrderRows, distributorStageRows, absRows, sourceReferences,
};

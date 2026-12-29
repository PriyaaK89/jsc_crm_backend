// models/incentive/incentiveSource.model.js — NEW (Incentive Management, Release 1, Dec 2026)
// READ-ONLY queries on existing tables (sales, credit_notes, receipts, abs_*, visits, ledgers).
// Nothing here writes to those tables. Columns and status values verified on 11 Dec 2026
// (Q1-Q15, F1-F13). Every function returns the individual source rows, so each incentive can
// be traced back to its vouchers / visits / bookings (stored in incentive_calc_sources).
//
// Row shape: { source_type, source_id, source_date, employee_id, value, sign, note }
const C = require("../../services/incentive/incentiveConstants");
const P = require("../../services/incentive/periodService");
const { newDistributorOwnerSql } = require("../../utils/ledgerOwner"); // NEW (Dec 2026)
const VC = require("../../utils/voucherCancel"); // NEW (Dec 2026): cancelled receipts never count

const n = (v) => Number(v) || 0;
const row = (type, r, value, sign = 1, note = null) => ({
  source_type: type, source_id: Number(r.id), source_date: r.d ? String(r.d).slice(0, 10) : null,
  employee_id: r.emp === null || r.emp === undefined ? null : Number(r.emp), value: n(value), sign, note,
});

// ---------------------------------------------------------------- SALES (decisions B1, B1a)
// Same attribution and amount as models/empTarget.model.js (My Targets): employee =
// COALESCE(assign_employee_id, employee_under_id), pre-tax subtotal (or sales_items.amount for
// chosen categories / items). Difference requested by B1a: only status = 'ACTIVE'.
const salesRows = async (conn, { employeeIds, start, end, basis, categoryIds = [], itemIds = [] }) => {
  const filtered = categoryIds.length || itemIds.length || basis === "QUANTITY";
  if (!filtered) {
    const [rows] = await conn.query(
      `SELECT s.id, s.sales_date AS d, COALESCE(s.assign_employee_id, s.employee_under_id) AS emp, s.subtotal AS v
         FROM sales s
        WHERE s.status = ?
          AND COALESCE(s.assign_employee_id, s.employee_under_id) IN (?)
          AND s.sales_date >= ? AND s.sales_date <= ?
        ORDER BY s.sales_date, s.id`,
      [C.SALE_COUNTED_STATUS, employeeIds, start, end]
    );
    return rows.map((r) => row("SALE", r, r.v, 1, "subtotal (pre-tax)"));
  }
  const valueCol = basis === "QUANTITY" ? "si.billed_qty" : "si.amount";
  const where = [];
  const params = [C.SALE_COUNTED_STATUS, employeeIds, start, end];
  if (categoryIds.length) { where.push("st.stock_category_id IN (?)"); params.push(categoryIds); }
  if (itemIds.length) { where.push("si.stock_item_id IN (?)"); params.push(itemIds); }
  const [rows] = await conn.query(
    `SELECT s.id, s.sales_date AS d, COALESCE(s.assign_employee_id, s.employee_under_id) AS emp, SUM(${valueCol}) AS v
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
  return rows.map((r) => row("SALE", r, r.v, 1, basis === "QUANTITY" ? "billed quantity of chosen items" : "item amount (pre-tax) of chosen items"));
};

// credit-note employee, decision B1a order: own assign -> own employee-under -> original sale's employee
const CN_EMPLOYEE = "COALESCE(cn.assign_employee_id, cn.employee_under_id, s.assign_employee_id, s.employee_under_id)";

// active credit notes in the period (their own date, decision B1), deducted from net sales
const creditNoteRows = async (conn, { employeeIds, start, end, basis, categoryIds = [], itemIds = [] }) => {
  const filtered = categoryIds.length || itemIds.length || basis === "QUANTITY";
  if (!filtered) {
    const [rows] = await conn.query(
      `SELECT cn.id, cn.credit_note_date AS d, ${CN_EMPLOYEE} AS emp, cn.subtotal AS v
         FROM credit_notes cn
         LEFT JOIN sales s ON s.id = cn.original_sale_id
        WHERE cn.status = ?
          AND ${CN_EMPLOYEE} IN (?)
          AND cn.credit_note_date >= ? AND cn.credit_note_date <= ?
        ORDER BY cn.credit_note_date, cn.id`,
      [C.SALE_COUNTED_STATUS, employeeIds, start, end]
    );
    return rows.map((r) => row("CREDIT_NOTE", r, r.v, -1, "credit note subtotal (pre-tax)"));
  }
  const valueCol = basis === "QUANTITY" ? "ci.return_qty" : "ci.amount";
  const where = [];
  const params = [C.SALE_COUNTED_STATUS, employeeIds, start, end];
  if (categoryIds.length) { where.push("st.stock_category_id IN (?)"); params.push(categoryIds); }
  if (itemIds.length) { where.push("ci.stock_item_id IN (?)"); params.push(itemIds); }
  const [rows] = await conn.query(
    `SELECT cn.id, cn.credit_note_date AS d, ${CN_EMPLOYEE} AS emp, SUM(${valueCol}) AS v
       FROM credit_notes cn
       LEFT JOIN sales s ON s.id = cn.original_sale_id
       INNER JOIN credit_note_items ci ON ci.credit_note_id = cn.id
       INNER JOIN stock_items st ON st.id = ci.stock_item_id
      WHERE cn.status = ?
        AND ${CN_EMPLOYEE} IN (?)
        AND cn.credit_note_date >= ? AND cn.credit_note_date <= ?
        ${where.length ? `AND ${where.join(" AND ")}` : ""}
      GROUP BY cn.id, cn.credit_note_date, cn.assign_employee_id, cn.employee_under_id, s.assign_employee_id, s.employee_under_id
      ORDER BY cn.credit_note_date, cn.id`,
    params
  );
  return rows.map((r) => row("CREDIT_NOTE", r, r.v, -1, "credit note items of chosen items"));
};

// active credit notes nobody can be credited with (report for Accounts, decision B1a)
const unattributedCreditNotes = async (conn, { start, end }) => {
  const [rows] = await conn.query(
    `SELECT cn.id, cn.voucher_no, cn.credit_note_date, cn.customer_ledger_id, l.ledger_name AS customer_name,
            cn.original_sale_id, s.voucher_no AS original_sale_voucher_no, cn.subtotal, cn.total_amount
       FROM credit_notes cn
       LEFT JOIN sales s ON s.id = cn.original_sale_id
       LEFT JOIN ledgers l ON l.id = cn.customer_ledger_id
      WHERE cn.status = ?
        AND ${CN_EMPLOYEE} IS NULL
        AND cn.credit_note_date >= ? AND cn.credit_note_date <= ?
      ORDER BY cn.credit_note_date DESC, cn.id DESC`,
    [C.SALE_COUNTED_STATUS, start, end]
  );
  return rows;
};

// ---------------------------------------------------------------- COLLECTION (decision B2)
// Same source and attribution as My Targets: receipts.total_amount by receipts.employee_under_id.
// The only exclusion: a receipt linked to an ABS advance payment that is BOUNCED
// (abs_payments.receipt_id / status, verified). No other bounce rule exists for ordinary
// receipts (verified: receipts have no status / bounce column) — none is invented here.
// CHANGED (Dec 2026): + the receipt is not cancelled (no new parameter)
const NOT_BOUNCED = `NOT EXISTS (SELECT 1 FROM abs_payments ap WHERE ap.receipt_id = r.id AND ap.status = ?) AND ${VC.active("RECEIPT", "r.id")}`;

const collectionRows = async (conn, { employeeIds, start, end }) => {
  const [rows] = await conn.query(
    `SELECT r.id, r.receipt_date AS d, r.employee_under_id AS emp, r.total_amount AS v
       FROM receipts r
      WHERE r.employee_under_id IN (?)
        AND r.receipt_date >= ? AND r.receipt_date <= ?
        AND ${NOT_BOUNCED}
      ORDER BY r.receipt_date, r.id`,
    [employeeIds, start, end, C.ABS_PAYMENT_BOUNCED_STATUS]
  );
  return rows.map((r) => row("RECEIPT", r, r.v, 1, "receipt total"));
};

// receipts left out because their ABS advance payment bounced (shown as a warning)
const bouncedAbsReceipts = async (conn, { employeeIds, start, end }) => {
  const [rows] = await conn.query(
    `SELECT r.id, r.voucher_no, r.receipt_date, r.total_amount
       FROM receipts r
      WHERE r.employee_under_id IN (?)
        AND r.receipt_date >= ? AND r.receipt_date <= ?
        AND EXISTS (SELECT 1 FROM abs_payments ap WHERE ap.receipt_id = r.id AND ap.status = ?)
        AND ${VC.active("RECEIPT", "r.id")}`,
    [employeeIds, start, end, C.ABS_PAYMENT_BOUNCED_STATUS]
  );
  return rows;
};

// Collection within the areas of one employee target — the same matching rule as
// models/empTarget.model.js getCollectionAchievement (most specific stored level decides).
const AREA_MATCH = `
  EXISTS (
    SELECT 1 FROM employee_target_areas a
     WHERE a.employee_target_id = ?
       AND (
            (a.village_id  IS NOT NULL AND a.village_id  = l.village_id)
         OR (a.village_id  IS NULL AND a.tehsil_id   IS NOT NULL AND a.tehsil_id   = l.tehsil_id)
         OR (a.tehsil_id   IS NULL AND a.district_id IS NOT NULL AND a.district_id = l.district_id)
         OR (a.district_id IS NULL AND a.state_id    IS NOT NULL AND a.state_id    = l.state_id)
       )
  )`;

const collectionRowsInAreas = async (conn, { employeeIds, start, end, targetId }) => {
  const [rows] = await conn.query(
    `SELECT r.id, r.receipt_date AS d, r.employee_under_id AS emp,
            SUM(CASE WHEN ${AREA_MATCH} THEN re.amount ELSE 0 END) AS v
       FROM receipts r
       INNER JOIN receipt_entries re ON re.receipt_id = r.id
       INNER JOIN ledgers l ON l.id = re.ledger_id
      WHERE r.employee_under_id IN (?)
        AND r.receipt_date >= ? AND r.receipt_date <= ?
        AND ${NOT_BOUNCED}
      GROUP BY r.id, r.receipt_date, r.employee_under_id
      HAVING v <> 0
      ORDER BY r.receipt_date, r.id`,
    [targetId, employeeIds, start, end, C.ABS_PAYMENT_BOUNCED_STATUS]
  );
  return rows.map((r) => row("RECEIPT", r, r.v, 1, "receipt entries inside the target's areas"));
};

// ---------------------------------------------------------------- VISITS (decision B3)
// visits.created_at is a TIMESTAMP: compared against IST day boundaries written in the
// session's time zone; each visit's IST date is used for same-party-same-day duplicates.
// Eligibility is applied in code so every rule shows up in the trace.
const visitRows = async (conn, { employeeIds, start, end, config, sessionOffset }) => {
  const [rows] = await conn.query(
    `SELECT v.id, v.user_id AS emp, v.customer_id, v.created_at, v.visit_type, v.visit_purpose,
            v.verification_status, v.visit_duration_seconds, v.latitude, v.longitude
       FROM visits v
      WHERE v.user_id IN (?)
        AND v.created_at >= ? AND v.created_at < ?
      ORDER BY v.created_at, v.id`,
    [employeeIds, P.istDayStartInSession(start, sessionOffset), P.istDayEndInSession(end, sessionOffset)]
  );
  const counted = [];
  const excluded = {};
  const seen = new Set();
  const skip = (why) => { excluded[why] = (excluded[why] || 0) + 1; };
  rows.forEach((v) => {
    const day = P.sessionTsToIstDate(v.created_at, sessionOffset);
    if (!config.required_statuses.includes(v.verification_status)) return skip(`status ${v.verification_status}`);
    if (config.visit_types.length && !config.visit_types.includes(v.visit_type)) return skip("visit type not in scheme");
    if (config.visit_purposes.length && !config.visit_purposes.includes(v.visit_purpose)) return skip("purpose not in scheme");
    if (config.min_duration_seconds !== null) {
      if (v.visit_duration_seconds === null || v.visit_duration_seconds === undefined) return skip("no duration recorded");
      if (Number(v.visit_duration_seconds) < config.min_duration_seconds) return skip("shorter than the minimum");
    }
    if (config.require_location && (v.latitude === null || v.longitude === null)) return skip("no location");
    if (config.dedupe_same_party_same_day && v.customer_id !== null && v.customer_id !== undefined) {
      const key = `${v.emp}|${v.customer_id}|${day}`;
      if (seen.has(key)) return skip("same party, same day");
      seen.add(key);
    }
    counted.push(row("VISIT", { id: v.id, d: day, emp: v.emp }, 1, 1, `${v.visit_type || "visit"} · ${v.verification_status}`));
  });
  return { rows: counted, excluded, total_found: rows.length };
};

// ---------------------------------------------------------------- ABS (decision B4)
// employee = abs_bookings.booked_by; deleted bookings (is_deleted = 1) never count.
const absRows = async (conn, { employeeIds, start, end, config }) => {
  const where = ["b.is_deleted = 0", "b.status IN (?)", "b.booked_by IN (?)"];
  const params = [config.statuses, employeeIds];
  if (config.season_ids.length) { where.push("b.season_id IN (?)"); params.push(config.season_ids); }

  if (config.basis === "ADVANCE_RECEIVED") {
    // posted (verified) advance payments collected in the period, on bookings in a counted status
    const [rows] = await conn.query(
      `SELECT p.id, p.collected_on AS d, b.booked_by AS emp, p.amount AS v, b.booking_no
         FROM abs_payments p
         INNER JOIN abs_bookings b ON b.id = p.booking_id
        WHERE ${where.join(" AND ")}
          AND p.status = ?
          AND p.collected_on >= ? AND p.collected_on <= ?
        ORDER BY p.collected_on, p.id`,
      [...params, C.ABS_PAYMENT_COUNTED_STATUS, start, end]
    );
    return rows.map((r) => row("ABS_PAYMENT", r, r.v, 1, `advance on ${r.booking_no}`));
  }

  where.push("b.booking_date >= ?", "b.booking_date <= ?");
  params.push(start, end);
  if (config.basis === "BOOKING_COUNT" || (config.basis === "BOOKING_AMOUNT" && !config.stock_item_ids.length)) {
    const [rows] = await conn.query(
      `SELECT b.id, b.booking_date AS d, b.booked_by AS emp, b.net_value AS v, b.booking_no, b.status
         FROM abs_bookings b
        WHERE ${where.join(" AND ")}
        ORDER BY b.booking_date, b.id`,
      params
    );
    return rows.map((r) => (config.basis === "BOOKING_COUNT"
      ? row("ABS_BOOKING", r, 1, 1, `${r.booking_no} · ${r.status}`)
      : row("ABS_BOOKING", r, r.v, 1, `${r.booking_no} net value`)));
  }
  // BOOKED_QTY, or BOOKING_AMOUNT of chosen items
  const valueCol = config.basis === "BOOKED_QTY" ? "i.qty" : "i.amount";
  if (config.stock_item_ids.length) { where.push("i.stock_item_id IN (?)"); params.push(config.stock_item_ids); }
  const [rows] = await conn.query(
    `SELECT b.id, b.booking_date AS d, b.booked_by AS emp, SUM(${valueCol}) AS v, b.booking_no
       FROM abs_bookings b
       INNER JOIN abs_booking_items i ON i.booking_id = b.id
      WHERE ${where.join(" AND ")}
      GROUP BY b.id, b.booking_date, b.booked_by, b.booking_no
      ORDER BY b.booking_date, b.id`,
    params
  );
  return rows.map((r) => row("ABS_BOOKING", r, r.v, 1, `${r.booking_no} ${config.basis === "BOOKED_QTY" ? "booked quantity" : "item amount"}`));
};

// ---------------------------------------------------------------- NEW DISTRIBUTOR (B5)
// Same rule as the NEW_DISTRIBUTOR target: new ledgers in "Sundry Debtors" by employee_under,
// by created_at (TIMESTAMP -> IST day boundaries).
// CHANGED (Dec 2026): by the employee the ledger was CREATED for (reassignment does not move it).
const newDistributorRows = async (conn, { employeeIds, start, end, sessionOffset }) => {
  const owner = await newDistributorOwnerSql("l");
  const [rows] = await conn.query(
    `SELECT l.id, l.created_at AS created_at, ${owner} AS emp, l.ledger_name
       FROM ledgers l
       INNER JOIN account_groups ag ON ag.id = l.group_id
      WHERE ag.group_name = ?
        AND ${owner} IN (?)
        AND l.created_at >= ? AND l.created_at < ?
      ORDER BY l.created_at, l.id`,
    [C.DEBTORS_GROUP, employeeIds, P.istDayStartInSession(start, sessionOffset), P.istDayEndInSession(end, sessionOffset)]
  );
  return rows.map((r) => row("LEDGER", { id: r.id, d: P.sessionTsToIstDate(r.created_at, sessionOffset), emp: r.emp }, 1, 1, r.ledger_name));
};

module.exports = {
  salesRows, creditNoteRows, unattributedCreditNotes, collectionRows, bouncedAbsReceipts,
  collectionRowsInAreas, visitRows, absRows, newDistributorRows,
};

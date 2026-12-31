// models/agingReport.model.js — NEW (Package Z, Dec 2026): party aging (APK "Aging Report").
//
// A bill = a sales bill with an amount still to receive (sales_bill_references with
// pending_amount > 0 and status PENDING / PARTIAL), the same rows the sale-time overdue check
// reads (sales.model getOverdueBills). Due date = the same rule as that check:
//   sale date + the party's CURRENT credit days (ledgers.default_credit_period),
//   or the stored sbr.due_date when the bill has no sale date.
// Age = days overdue on the given day (IST), grouped:
//   NOT_DUE (due today or later / no due date) · D0_30 (1-30 days overdue) ·
//   D31_60 (31-60 days overdue) · D60_PLUS (more than 60 days overdue)
// Read only.
const db = require("../config/db");
const { assignedToAnySql } = require("../utils/ledgerAssignment");
const { locationConditions } = require("../utils/ledgerLocationFilter"); // NEW (31 Dec 2026): State / District filter

const BUCKETS = ["NOT_DUE", "D0_30", "D31_60", "D60_PLUS"];
const BUCKET_LABELS = { NOT_DUE: "Not yet due", D0_30: "0–30 days", D31_60: "30–60 days", D60_PLUS: "60+ days" };
const MAX_LIMIT = 100;

const DUE_SQL = `(CASE WHEN s.sales_date IS NOT NULL
                       THEN DATE_ADD(s.sales_date, INTERVAL IFNULL(l.default_credit_period,0) DAY)
                       ELSE sbr.due_date END)`;

// one row per pending bill, with its age (days_overdue may be <= 0 = not due yet)
const BILLS_SQL = `
  SELECT
    sbr.id,
    sbr.ledger_id,
    l.ledger_name,
    l.location,
    l.employee_under,
    u.name AS officer_name,
    sbr.sale_id,
    s.voucher_no,
    sbr.reference_no,
    DATE_FORMAT(s.sales_date, '%Y-%m-%d') AS bill_date,
    IFNULL(l.default_credit_period, 0) AS credit_days,
    DATE_FORMAT(${DUE_SQL}, '%Y-%m-%d') AS due_date,
    DATEDIFF(?, ${DUE_SQL}) AS days_overdue,
    sbr.bill_amount,
    sbr.pending_amount,
    sbr.status
  FROM sales_bill_references sbr
  INNER JOIN ledgers l ON l.id = sbr.ledger_id
  LEFT JOIN sales s ON s.id = sbr.sale_id
  LEFT JOIN users u ON u.id = l.employee_under
  WHERE sbr.pending_amount > 0
    AND sbr.status IN ('PENDING', 'PARTIAL')`;

const bucketOf = (daysOverdue, dueDate) => {
  if (!dueDate || daysOverdue === null || daysOverdue === undefined) return "NOT_DUE";
  const d = Number(daysOverdue);
  if (!(d > 0)) return "NOT_DUE";
  if (d <= 30) return "D0_30";
  if (d <= 60) return "D31_60";
  return "D60_PLUS";
};

const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

/**
 * Every pending bill the user may see.
 * @param {{ today: string, userIds: number[]|null, ledgerId?: number, search?: string, stateId?: number, districtId?: number }} f
 *   userIds null = every party (Admin / VIEW_ALL_DISTRIBUTORS), else parties assigned to these users
 */
const loadBills = async ({ today, userIds, ledgerId, search, stateId, districtId }, runner = db) => { // CHANGED (31 Dec 2026): + stateId, districtId
  if (Array.isArray(userIds) && !userIds.length) return [];
  let sql = BILLS_SQL;
  const params = [today];
  if (Array.isArray(userIds)) {
    const a = assignedToAnySql("l", userIds);
    sql += ` AND ${a.sql}`;
    params.push(...a.params);
  }
  if (ledgerId) {
    sql += " AND sbr.ledger_id = ?";
    params.push(ledgerId);
  }
  // NEW (31 Dec 2026): the party's State / District (id or the name shown; same rule as the Dealer List)
  const loc = locationConditions({ stateId, districtId }, "l");
  if (loc.sql.length) {
    sql += ` AND ${loc.sql.join(" AND ")}`;
    params.push(...loc.params);
  }
  if (search) {
    sql += " AND (l.ledger_name LIKE ? OR l.location LIKE ? OR sbr.reference_no LIKE ? OR s.voucher_no LIKE ?)";
    const s = `%${search}%`;
    params.push(s, s, s, s);
  }
  sql += " ORDER BY sbr.ledger_id ASC, due_date ASC, sbr.id ASC";
  const [rows] = await runner.query(sql, params);
  return rows.map((r) => {
    const pending = round2(r.pending_amount);
    const bill = round2(r.bill_amount);
    const days = r.days_overdue === null || r.days_overdue === undefined ? null : Number(r.days_overdue);
    return {
      id: r.id,
      ledger_id: r.ledger_id,
      ledger_name: r.ledger_name,
      location: r.location || "",
      officer_name: r.officer_name || "",
      sale_id: r.sale_id || null,
      bill_no: r.voucher_no || r.reference_no || "",
      reference_no: r.reference_no || "",
      bill_date: r.bill_date || null,
      credit_days: Number(r.credit_days || 0),
      due_date: r.due_date || null,
      days_overdue: days !== null && days > 0 ? days : 0,
      bill_amount: bill,
      received_amount: round2(Math.max(bill - pending, 0)),
      pending_amount: pending,
      status: r.status,
      bucket: bucketOf(days, r.due_date),
    };
  });
};

const emptyTotals = () => Object.fromEntries(BUCKETS.map((b) => [b, { amount: 0, bills: 0 }]));

const addTo = (totals, bill) => {
  const t = totals[bill.bucket];
  t.amount = round2(t.amount + bill.pending_amount);
  t.bills += 1;
};

// totals per bucket + overdue / outstanding
const summarize = (bills) => {
  const buckets = emptyTotals();
  bills.forEach((b) => addTo(buckets, b));
  const overdue = round2(buckets.D0_30.amount + buckets.D31_60.amount + buckets.D60_PLUS.amount);
  return {
    buckets,
    total_overdue: overdue,
    total_outstanding: round2(overdue + buckets.NOT_DUE.amount),
    overdue_bills: buckets.D0_30.bills + buckets.D31_60.bills + buckets.D60_PLUS.bills,
    total_bills: bills.length,
  };
};

// party-wise rows (only parties with something pending), most overdue first
const byParty = (bills) => {
  const map = new Map();
  for (const b of bills) {
    if (!map.has(b.ledger_id)) {
      map.set(b.ledger_id, {
        ledger_id: b.ledger_id,
        ledger_name: b.ledger_name,
        location: b.location,
        officer_name: b.officer_name,
        oldest_days_overdue: 0,
        _bills: [],
      });
    }
    const p = map.get(b.ledger_id);
    p._bills.push(b);
    if (b.days_overdue > p.oldest_days_overdue) p.oldest_days_overdue = b.days_overdue;
  }
  return [...map.values()]
    .map(({ _bills, ...p }) => ({ ...p, ...summarize(_bills) }))
    .sort((a, b) => b.total_overdue - a.total_overdue || b.oldest_days_overdue - a.oldest_days_overdue
      || String(a.ledger_name).localeCompare(String(b.ledger_name)));
};

// is this party assigned (primary or additional employee) to one of these users?
const partyVisible = async (ledgerId, userIds, runner = db) => {
  if (!Array.isArray(userIds) || !userIds.length) return false;
  const a = assignedToAnySql("l", userIds);
  const [rows] = await runner.query(`SELECT l.id FROM ledgers l WHERE l.id = ? AND ${a.sql} LIMIT 1`, [ledgerId, ...a.params]);
  return rows.length > 0;
};

module.exports = { BUCKETS, BUCKET_LABELS, MAX_LIMIT, bucketOf, loadBills, summarize, byParty, partyVisible };

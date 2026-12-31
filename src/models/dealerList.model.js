// Dealer List (Flutter "Dealer List" screen).
// A dealer = a ledger in the "Sundry Debtors" account group (ledgers.group_id -> account_groups).
//
// Balance of a dealer (same rule as ledger.model.getCurrentLedgerBalance):
//   opening balance (Dr = +, Cr = -) + every non-cancelled ledger_transactions row
//   (entry_type Dr = +amount, Cr = -amount).
//   Positive = Dr (the dealer owes us), negative = Cr (the dealer is in credit).
//
// Summary over the WHOLE filtered set (not only the page):
//   total_dealers = number of dealers
//   total_debit   = sum of the Dr balances
//   total_credit  = sum of the Cr balances (shown as a positive amount)
const db = require("../config/db");
const { assignedToAnySql, TABLE: ASSIGN_TABLE } = require("../utils/ledgerAssignment"); // NEW — several employees per ledger
const { locationConditions, norm, stateMatchExpr } = require("../utils/ledgerLocationFilter"); // NEW (31 Dec 2026)

const DEBTOR_GROUP = "Sundry Debtors";
const MAX_LIMIT = 100;

// signed balance of ledger l (correlated: one indexed lookup per dealer)
const BALANCE_SQL = `
  (CASE WHEN l.balance_type = 'Cr' THEN -COALESCE(l.opening_balance, 0) ELSE COALESCE(l.opening_balance, 0) END)
  + COALESCE((
      SELECT SUM(CASE WHEN lt.entry_type = 'Dr' THEN lt.amount ELSE -lt.amount END)
      FROM ledger_transactions lt
      WHERE lt.ledger_id = l.id AND lt.is_cancelled = 0
    ), 0)`;

// NEW (Dec 2026): overdue of a dealer = pending sales bills past their due date, the SAME rule as
// the Aging Report (models/agingReport.model.js): due = sale date + the party's credit days
// (ledgers.default_credit_period), or sbr.due_date when the bill has no sale date; overdue when
// the due date is before today (IST). today is made by the server (YYYY-MM-DD), never user input.
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// CHANGED (Dec 2026): period = { from, to } -> only bills dated in that period (sale date, or the
// stored due date for a bill without a sale) -- used by the summary date filter
const overdueSql = (today, what = "SUM(sbr.pending_amount)", period = null) => {
  if (!DATE_RE.test(String(today))) throw new Error("bad date");
  if (period && !(DATE_RE.test(String(period.from)) && DATE_RE.test(String(period.to)))) throw new Error("bad date");
  const inPeriod = period
    ? `AND COALESCE(s.sales_date, sbr.due_date) >= '${period.from}'
        AND COALESCE(s.sales_date, sbr.due_date) < DATE_ADD('${period.to}', INTERVAL 1 DAY)`
    : "";
  return `COALESCE((
      SELECT ${what}
      FROM sales_bill_references sbr
      LEFT JOIN sales s ON s.id = sbr.sale_id
      WHERE sbr.ledger_id = l.id
        AND sbr.pending_amount > 0
        AND sbr.status IN ('PENDING', 'PARTIAL')
        AND (CASE WHEN s.sales_date IS NOT NULL
                  THEN DATE_ADD(s.sales_date, INTERVAL IFNULL(l.default_credit_period,0) DAY)
                  ELSE sbr.due_date END) < '${today}'
        ${inPeriod}
    ), 0)`;
};

// NEW (Dec 2026): summary of ACTIVITY in a period (Dealer List date filter). Same dealers as the
// list (scope, search, State / District); the dealer list itself and its tabs are not changed.
//   total_dealers = dealers created in the period (ledgers.created_at)
//   total_debit   = Dr entries in the period (ledger_transactions, not cancelled)
//   total_credit  = Cr entries in the period
//   total_overdue = bills dated in the period that are overdue today (same rule as above)
const periodSummary = async (w, period, today) => {
  const P = [period.from, period.to];
  const sumOf = (type) => `COALESCE((
      SELECT SUM(lt.amount) FROM ledger_transactions lt
       WHERE lt.ledger_id = l.id AND lt.is_cancelled = 0 AND lt.entry_type = '${type}'
         AND lt.transaction_date >= ? AND lt.transaction_date < DATE_ADD(?, INTERVAL 1 DAY)
    ), 0)`;
  const [[s]] = await db.query(
    `SELECT COALESCE(SUM(x.is_new), 0) AS new_dealers,
            COALESCE(SUM(x.dr), 0) AS total_debit,
            COALESCE(SUM(x.cr), 0) AS total_credit,
            COALESCE(SUM(x.overdue), 0) AS total_overdue,
            COALESCE(SUM(CASE WHEN ROUND(x.overdue, 2) > 0 THEN 1 ELSE 0 END), 0) AS overdue_count
     FROM (
       SELECT CASE WHEN l.created_at >= ? AND l.created_at < DATE_ADD(?, INTERVAL 1 DAY) THEN 1 ELSE 0 END AS is_new,
              ${sumOf("Dr")} AS dr,
              ${sumOf("Cr")} AS cr,
              ${overdueSql(today, "SUM(sbr.pending_amount)", period)} AS overdue
       ${FROM_SQL}
       WHERE ${w.sql}
     ) x`,
    [...P, ...P, ...P, ...w.params],
  );
  const dr = round2(s.total_debit);
  const cr = round2(s.total_credit);
  return {
    from: period.from,
    to: period.to,
    total_dealers: num(s.new_dealers),
    total_debit: dr,
    total_credit: cr,
    net_balance: round2(dr - cr),
    total_overdue: round2(s.total_overdue),
    overdue_count: num(s.overdue_count),
  };
};

// filters: { userIds: [ids] | null (null = every dealer), search, stateId, districtId }
// CHANGED (Dec 2026): + state / district of the ledger (ledgers.state_id / district_id)
const buildWhere = ({ userIds, search, stateId, districtId }) => {
  const where = ["ag.group_name = ?"];
  const params = [DEBTOR_GROUP];
  // CHANGED (31 Dec 2026): State / District match the id OR the name shown in the list
  // (utils/ledgerLocationFilter.js). Before: only l.state_id = ? / l.district_id = ?
  const loc = locationConditions({ stateId, districtId }, "l");
  where.push(...loc.sql);
  params.push(...loc.params);
  if (userIds) {
    if (!userIds.length) return null;
    // primary employee or an additional employee is one of these users
    const a = assignedToAnySql("l", userIds);
    where.push(a.sql);
    params.push(...a.params);
  }
  if (search) {
    const s = `%${search}%`;
    where.push(`(
      l.ledger_name LIKE ? OR l.location LIKE ? OR l.state LIKE ? OR l.pincode LIKE ?
      OR u.name LIKE ? OR lod.contact LIKE ? OR lod.address LIKE ? OR lod.customer_name LIKE ?
    )`);
    params.push(s, s, s, s, s, s, s, s);
  }
  return { sql: where.join(" AND "), params };
};

// one ledger_other_details row per ledger (the first one), same as ledger.model
const FROM_SQL = `
  FROM ledgers l
  INNER JOIN account_groups ag ON ag.id = l.group_id
  LEFT JOIN users u ON u.id = l.employee_under
  LEFT JOIN ledger_other_details lod ON lod.id = (
    SELECT MIN(lod2.id) FROM ledger_other_details lod2 WHERE lod2.ledger_id = l.id
  )`;

const num = (v) => Number(v) || 0;
const round2 = (v) => Math.round(num(v) * 100) / 100;

// "9828734645 / 9414731234" , "98287 34645" -> ["9828734645", "9414731234"]
const splitPhones = (...values) => {
  const out = [];
  for (const v of values) {
    if (v === null || v === undefined) continue;
    for (const part of String(v).split(/[\/,;|]+/)) {
      const digits = part.replace(/[^\d+]/g, "");
      if (digits.replace(/\D/g, "").length >= 6 && !out.includes(digits)) out.push(digits);
    }
  }
  return out;
};

const joinAddress = (...parts) => {
  const out = [];
  for (const p of parts) {
    const t = String(p === null || p === undefined ? "" : p).trim();
    if (t && !out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  return out.join(", ");
};

// NEW (stock-ledger)
const STATUS_LABELS = { ACTIVE: "Active", DEACTIVATED: "Deactivated", DEFAULTER: "Deactivated (Defaulter)" };

const shapeDealer = (r) => {
  const balance = round2(r.balance);
  return {
    id: r.id,
    ledger_id: r.id,
    ledger_name: r.ledger_name,
    // NEW (stock-ledger): ledger status shown next to the name in the APK
    ledger_status: r.ledger_status || "ACTIVE",
    ledger_status_label: STATUS_LABELS[r.ledger_status || "ACTIVE"] || "Active",
    location: r.location || "",
    contact_person: r.contact_person || "",
    phones: splitPhones(r.contact, r.customer_contact),
    address: joinAddress(r.address, r.location, r.district, r.state, r.pincode),
    state: r.state || "",
    pincode: r.pincode || "",
    officer_id: r.employee_under || null,
    officer_name: r.officer_name || "",
    // NEW: additional employees of the dealer (ids); the primary is officer_id
    additional_employee_ids: String(r.additional_employee_ids || "")
      .split(",")
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0),
    credit_limit: round2(r.credit_limit),
    balance, // signed: + Dr, - Cr
    balance_amount: Math.abs(balance),
    balance_type: balance < 0 ? "Cr" : "Dr",
    gst_no: r.gst_no || "",
    // GPS of the latest visit to this dealer (visits are made at the dealer's shop);
    // null when the dealer was never visited with GPS. Find Location falls back to the address.
    latitude: coord(r.last_visit_lat, 90),
    longitude: coord(r.last_visit_lng, 180),
    // NEW (Dec 2026)
    overdue_amount: round2(r.overdue_amount),
    overdue_bills: num(r.overdue_bills),
    state_id: r.state_id || null,
    district_id: r.district_id || null,
  };
};

// a usable coordinate, or null (0 / empty / out of range = not a real GPS fix)
const coord = (v, max) => {
  const n = Number(v);
  return Number.isFinite(n) && n !== 0 && Math.abs(n) <= max ? n : null;
};

/**
 * @param {{ userIds: number[]|null, search?: string, page?: number, limit?: number }} f
 * @returns {{ items, summary, pagination }}
 */

  // CHANGED (Dec 2026): + balanceType "overdue" (highest overdue first), stateId, districtId, today
  // CHANGED (Dec 2026): + period { from, to } -> period_summary (the list and `summary` unchanged)
  const listDealers = async ({ userIds, search = "", balanceType = "", page = 1, limit = 20, stateId = null, districtId = null, today, period = null }) => {
  const lim = Math.min(Math.max(Number(limit) || 20, 1), MAX_LIMIT);
  const pg = Math.max(Number(page) || 1, 1);
  const w = buildWhere({ userIds, search: String(search || "").trim(), stateId, districtId });
  const day = today || new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10); // IST
  const OVERDUE = overdueSql(day);
  const empty = {
    items: [],
    summary: { total_dealers: 0, total_debit: 0, total_credit: 0, net_balance: 0, total_overdue: 0, overdue_count: 0 },
    period_summary: period ? { from: period.from, to: period.to, total_dealers: 0, total_debit: 0, total_credit: 0, net_balance: 0, total_overdue: 0, overdue_count: 0 } : null,
    pagination: { page: pg, limit: lim, total: 0, total_pages: 1, has_more: false },
  };
  if (!w) return empty;

    // applies to the list only, not to the summary tiles
  let listWhere = w.sql;
  if (balanceType === "debit") listWhere += ` AND ROUND(${BALANCE_SQL}, 2) > 0`;
  if (balanceType === "credit") listWhere += ` AND ROUND(${BALANCE_SQL}, 2) < 0`;
  if (balanceType === "overdue") listWhere += ` AND ROUND(${OVERDUE}, 2) > 0`; // NEW (Dec 2026)
  const orderBy = balanceType === "overdue" ? "overdue_amount DESC, l.ledger_name ASC, l.id ASC" : "l.ledger_name ASC, l.id ASC";

  const [rows] = await db.query(
    `SELECT l.id, l.ledger_name, l.ledger_status, l.location, l.state, l.pincode, l.gst_no, l.credit_limit, l.employee_under,
            l.state_id, l.district_id,
            ${OVERDUE} AS overdue_amount,
            ${overdueSql(day, "COUNT(*)")} AS overdue_bills,
            u.name AS officer_name,
            (SELECT GROUP_CONCAT(lea2.user_id) FROM ${ASSIGN_TABLE} lea2
              WHERE lea2.ledger_id = l.id AND lea2.is_active = 1) AS additional_employee_ids,
            lod.contact, lod.customer_name AS contact_person, lod.address, lod.district,
            (SELECT c.contact_number FROM customers c
              WHERE c.type = 'distributor' AND c.distributor_ledger_id = l.id
              LIMIT 1) AS customer_contact,
            (SELECT v.latitude FROM visits v
              INNER JOIN customers vc ON vc.id = v.customer_id
              WHERE vc.type = 'distributor' AND vc.distributor_ledger_id = l.id
                AND v.latitude IS NOT NULL AND v.longitude IS NOT NULL
                AND v.latitude <> 0 AND v.longitude <> 0
              ORDER BY v.id DESC LIMIT 1) AS last_visit_lat,
            (SELECT v.longitude FROM visits v
              INNER JOIN customers vc ON vc.id = v.customer_id
              WHERE vc.type = 'distributor' AND vc.distributor_ledger_id = l.id
                AND v.latitude IS NOT NULL AND v.longitude IS NOT NULL
                AND v.latitude <> 0 AND v.longitude <> 0
              ORDER BY v.id DESC LIMIT 1) AS last_visit_lng,
            ${BALANCE_SQL} AS balance
     ${FROM_SQL}
    
          WHERE ${listWhere}
     ORDER BY ${orderBy}
     LIMIT ? OFFSET ?`,
    [...w.params, lim, (pg - 1) * lim],
  );

  // summary of the whole filtered set (all pages)
  const [[s]] = await db.query(
    `SELECT COUNT(*) AS total_dealers,
            COALESCE(SUM(CASE WHEN ROUND(x.balance, 2) > 0 THEN 1 ELSE 0 END), 0) AS debit_count,
            COALESCE(SUM(CASE WHEN ROUND(x.balance, 2) < 0 THEN 1 ELSE 0 END), 0) AS credit_count,
            COALESCE(SUM(CASE WHEN x.balance > 0 THEN x.balance ELSE 0 END), 0) AS total_debit,
            COALESCE(SUM(CASE WHEN x.balance < 0 THEN -x.balance ELSE 0 END), 0) AS total_credit,
            COALESCE(SUM(CASE WHEN ROUND(x.overdue, 2) > 0 THEN 1 ELSE 0 END), 0) AS overdue_count,
            COALESCE(SUM(x.overdue), 0) AS total_overdue
     FROM (
       SELECT ${BALANCE_SQL} AS balance, ${OVERDUE} AS overdue
       ${FROM_SQL}
       WHERE ${w.sql}
     ) x`,
    w.params,
  );

  const total = num(
    balanceType === "debit" ? s.debit_count
      : balanceType === "credit" ? s.credit_count
        : balanceType === "overdue" ? s.overdue_count
          : s.total_dealers,
  );
  const totalPages = Math.max(Math.ceil(total / lim), 1);
  const totalDebit = round2(s.total_debit);
  const totalCredit = round2(s.total_credit);
  return {
    items: rows.map(shapeDealer),
    summary: {
      total_dealers: num(s.total_dealers),
      total_debit: totalDebit,
      total_credit: totalCredit,
      net_balance: round2(totalDebit - totalCredit),
      total_overdue: round2(s.total_overdue), // NEW (Dec 2026)
      overdue_count: num(s.overdue_count),
    },
    // NEW (Dec 2026): the summary tiles for the chosen period (null = no period chosen)
    period_summary: period ? await periodSummary(w, period, day) : null,
    pagination: { page: pg, limit: lim, total, total_pages: totalPages, has_more: pg < totalPages },
  };
};

// owner of a ledger (for the party-ledger access check); null when it does not exist
const getLedgerOwner = async (ledgerId) => {
  const [rows] = await db.query(
    `SELECT l.id, l.employee_under, ag.group_name,
            (SELECT GROUP_CONCAT(lea.user_id) FROM ${ASSIGN_TABLE} lea
              WHERE lea.ledger_id = l.id AND lea.is_active = 1) AS additional_employee_ids
     FROM ledgers l
     LEFT JOIN account_groups ag ON ag.id = l.group_id
     WHERE l.id = ?`,
    [ledgerId],
  );
  if (!rows[0]) return null;
  // NEW: assigned_employee_ids = primary + additional employees
  const extra = String(rows[0].additional_employee_ids || "")
    .split(",")
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0);
  const assigned = [];
  if (rows[0].employee_under) assigned.push(Number(rows[0].employee_under));
  for (const id of extra) if (!assigned.includes(id)) assigned.push(id);
  return { ...rows[0], assigned_employee_ids: assigned };
};

/**
 * Visits made to one dealer (newest first).
 * A distributor visit is stored against the dealer's `customers` row
 * (type = 'distributor', distributor_ledger_id = the ledger), see customer.model.findOrCreateDistributorCustomer.
 * @param {{ ledgerId: number, userIds: number[]|null, page?: number, limit?: number }} f
 *   userIds = whose visits may be shown (null = everybody's)
 */
const listDealerVisits = async ({ ledgerId, userIds, page = 1, limit = 20 }) => {
  const lim = Math.min(Math.max(Number(limit) || 20, 1), MAX_LIMIT);
  const pg = Math.max(Number(page) || 1, 1);
  if (userIds && !userIds.length) {
    return { items: [], pagination: { page: pg, limit: lim, total: 0, total_pages: 1, has_more: false } };
  }

  const where = ["c.type = 'distributor'", "c.distributor_ledger_id = ?"];
  const params = [ledgerId];
  if (userIds) {
    where.push("v.user_id IN (?)");
    params.push(userIds);
  }
  const from = `
    FROM visits v
    INNER JOIN customers c ON c.id = v.customer_id
    LEFT JOIN users u ON u.id = v.user_id
    WHERE ${where.join(" AND ")}`;

  const [[cnt]] = await db.query(`SELECT COUNT(*) AS total ${from}`, params);
  const [rows] = await db.query(
    `SELECT v.id, v.user_id, u.name AS employee_name, v.visit_type, v.visit_purpose, v.visit_outcome,
            v.comment, v.reminder_date, v.reminder_time, v.reminder_reason, v.priority,
            v.latitude, v.longitude, v.visit_start_time, v.visit_duration_seconds, v.created_at
     ${from}
     ORDER BY v.created_at DESC, v.id DESC
     LIMIT ? OFFSET ?`,
    [...params, lim, (pg - 1) * lim],
  );

  const total = num(cnt && cnt.total);
  const totalPages = Math.max(Math.ceil(total / lim), 1);
  return {
    items: rows.map((r) => ({
      id: r.id,
      user_id: r.user_id,
      employee_name: r.employee_name || "",
      visit_type: r.visit_type || "",
      visit_purpose: r.visit_purpose || "",
      visit_outcome: r.visit_outcome || "",
      comment: r.comment || "",
      reminder_date: r.reminder_date || null,
      reminder_time: r.reminder_time || null,
      reminder_reason: r.reminder_reason || "",
      priority: r.priority || "",
      latitude: coord(r.latitude, 90),
      longitude: coord(r.longitude, 180),
      visit_start_time: r.visit_start_time || null,
      visit_duration_seconds: r.visit_duration_seconds === null || r.visit_duration_seconds === undefined
        ? null
        : num(r.visit_duration_seconds),
      created_at: r.created_at,
    })),
    pagination: { page: pg, limit: lim, total, total_pages: totalPages, has_more: pg < totalPages },
  };
};

// NEW (Dec 2026): State / District filter options of the dealers the user may see (with counts).
// districts are those of stateId (all districts when no state is chosen).
const listLocationFilters = async ({ userIds, stateId = null }) => {
  const w = buildWhere({ userIds, search: "" });
  if (!w) return { states: [], districts: [], without_state: 0, without_district: 0, total: 0 };
  // CHANGED (31 Dec 2026): a ledger counts for a State / District by its id OR its name (as shown);
  // before only ledgers with the id columns filled were counted
  const [states] = await db.query(
    `SELECT gs.id AS id, gs.state_name AS name, COUNT(DISTINCT l.id) AS count
       ${FROM_SQL}
       INNER JOIN geo_states gs ON ${stateMatchExpr("l", "gs.id")}
      WHERE ${w.sql}
      GROUP BY gs.id, gs.state_name
      ORDER BY gs.state_name ASC`,
    w.params,
  );
  const loc = locationConditions({ stateId }, "l");
  const dw = stateId ? `${w.sql} AND ${loc.sql[0]} AND gd.state_id = ?` : w.sql;
  const dp = stateId ? [...w.params, ...loc.params, stateId] : w.params;
  const [districts] = await db.query(
    `SELECT gd.id AS id, gd.district_name_english AS name, gd.state_id, COUNT(DISTINCT l.id) AS count
       ${FROM_SQL}
       INNER JOIN geo_districts gd ON (gd.id = l.district_id
         OR (${norm("lod.district")} <> '' AND ${norm("gd.district_name_english")} = ${norm("lod.district")}))
      WHERE ${dw}
      GROUP BY gd.id, gd.district_name_english, gd.state_id
      ORDER BY gd.district_name_english ASC`,
    dp,
  );
  const [[c]] = await db.query(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN NOT EXISTS (
              SELECT 1 FROM geo_states gs2 WHERE ${stateMatchExpr("l", "gs2.id")}) THEN 1 ELSE 0 END), 0) AS without_state,
            COALESCE(SUM(CASE WHEN l.district_id IS NULL AND NOT EXISTS (
              SELECT 1 FROM geo_districts gd2 WHERE ${norm("lod.district")} <> '' AND ${norm("gd2.district_name_english")} = ${norm("lod.district")}) THEN 1 ELSE 0 END), 0) AS without_district
       ${FROM_SQL}
      WHERE ${w.sql}`,
    w.params,
  );
  // Previous queries (ids only):
  //   states:    ... LEFT JOIN geo_states gs ON gs.id = l.state_id WHERE ... AND l.state_id IS NOT NULL GROUP BY l.state_id
  //   districts: ... LEFT JOIN geo_districts gd ON gd.id = l.district_id WHERE ... AND l.district_id IS NOT NULL
  const shape = (r) => ({ id: Number(r.id), name: r.name || `#${r.id}`, count: num(r.count), ...(r.state_id ? { state_id: Number(r.state_id) } : {}) });
  return {
    states: states.map(shape),
    districts: districts.map(shape),
    without_state: num(c.without_state),
    without_district: num(c.without_district),
    total: num(c.total),
  };
};

module.exports = { DEBTOR_GROUP, listDealers, listDealerVisits, getLedgerOwner, listLocationFilters, _splitPhones: splitPhones };
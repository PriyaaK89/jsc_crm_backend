// models/distributorCreditReport.model.js — NEW (31 Dec 2026): CRM "Distributor Credit Report"
//
// One row per distributor (ledger group "Sundry Debtors", like the Dealer List) with
//   credit_limit      ledgers.credit_limit            (master setting)
//   credit_days       ledgers.default_credit_period   (master setting)
//   outstanding       current balance, Dr = owed      (same rule as the Dealer List)
//   available_credit  credit_limit - outstanding       (only when a limit is set)
//   utilization_pct   outstanding / credit_limit
//   overdue_amount    pending sales bills past their due date (same rule as the Aging Report)
//   overdue_days      days the OLDEST overdue bill is past its due date
// State / District / Area are those shown on the ledger (id, else the text); Area = tehsil
// (else the ledger's location). Territory = the Assign Area territory whose current areas cover the
// ledger's tehsil, else its whole district. Employee = the ledger's primary employee.
const db = require("../config/db");
const aging = require("./agingReport.model");
const { DEBTOR_GROUP } = require("./dealerList.model");
const { norm, txt } = require("../utils/ledgerLocationFilter");

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

const BALANCE_SQL = `
  (CASE WHEN l.balance_type = 'Cr' THEN -COALESCE(l.opening_balance, 0) ELSE COALESCE(l.opening_balance, 0) END)
  + COALESCE((
      SELECT SUM(CASE WHEN lt.entry_type = 'Dr' THEN lt.amount ELSE -lt.amount END)
      FROM ledger_transactions lt
      WHERE lt.ledger_id = l.id AND COALESCE(lt.is_cancelled, 0) = 0
    ), 0)`;

// CHANGED (31 Dec 2026, live data): the state and district a ledger SHOWS: its ids, else its texts; a
// ledger with no state at all takes the state of its district (a district name used in one state only)
const KNOWN_STATE = `COALESCE(l.state_id, (SELECT gs2.id FROM geo_states gs2 WHERE ${norm("gs2.state_name")} = ${norm("l.state")} LIMIT 1))`;
const DISTRICT_ID = `COALESCE(l.district_id, (SELECT CASE WHEN COUNT(*) = 1 THEN MIN(gd2.id) END FROM geo_districts gd2
    WHERE ${norm("lod.district")} <> '' AND ${norm("gd2.district_name_english")} = ${norm("lod.district")}
      AND (${KNOWN_STATE} IS NULL OR gd2.state_id = ${KNOWN_STATE})))`;
const STATE_ID = `COALESCE(${KNOWN_STATE}, (SELECT gd3.state_id FROM geo_districts gd3 WHERE gd3.id = ${DISTRICT_ID}))`;

const PARTIES_SQL = `
  SELECT l.id, l.ledger_name, l.ledger_status, l.location,
         COALESCE(l.credit_limit, 0) AS credit_limit,
         COALESCE(l.default_credit_period, 0) AS credit_days,
         ${BALANCE_SQL} AS outstanding,
         l.employee_under, u.name AS employee_name,
         lod.contact,
         ${STATE_ID} AS state_id,
         COALESCE(${txt("gs.state_name")}, ${txt("NULLIF(TRIM(l.state), '')")},
                  ${txt(`(SELECT gs4.state_name FROM geo_states gs4 WHERE gs4.id = ${STATE_ID})`)}) AS state_name,
         ${DISTRICT_ID} AS district_id,
         COALESCE(${txt("gd.district_name_english")}, ${txt("NULLIF(TRIM(lod.district), '')")}) AS district_name,
         l.tehsil_id,
         COALESCE(${txt("gt.tehsil_name")}, ${txt("NULLIF(TRIM(lod.tehsil), '')")}, ${txt("NULLIF(TRIM(l.location), '')")}) AS area_name
    FROM ledgers l
    INNER JOIN account_groups ag ON ag.id = l.group_id
    LEFT JOIN users u ON u.id = l.employee_under
    LEFT JOIN ledger_other_details lod ON lod.id = (SELECT MIN(lod2.id) FROM ledger_other_details lod2 WHERE lod2.ledger_id = l.id)
    LEFT JOIN geo_states gs ON gs.id = l.state_id
    LEFT JOIN geo_districts gd ON gd.id = l.district_id
    LEFT JOIN geo_tehsils gt ON gt.id = l.tehsil_id
   WHERE ag.group_name = ?`;

// current areas of the Assign Area territories (none when that module's tables are missing)
const loadTerritoryAreas = async (runner) => {
  try {
    const [rows] = await runner.query(
      `SELECT ata.territory_id, at.name AS territory_name, ata.district_id, ata.tehsil_id
         FROM area_territory_areas ata
         INNER JOIN area_territories at ON at.id = ata.territory_id AND at.is_active = 1
        WHERE ata.removed_at IS NULL`,
    );
    return rows;
  } catch (e) {
    if (e.code === "ER_NO_SUCH_TABLE" || /no such table/i.test(String(e.message))) return [];
    throw e;
  }
};

// every distributor with its credit figures (filters and grouping are applied by the caller)
const loadParties = async ({ today, search = "" }, runner = db) => {
  let sql = PARTIES_SQL;
  const params = [DEBTOR_GROUP];
  if (search) {
    sql += " AND (l.ledger_name LIKE ? OR l.location LIKE ? OR u.name LIKE ? OR lod.contact LIKE ?)";
    const s = `%${search}%`;
    params.push(s, s, s, s);
  }
  sql += " ORDER BY l.ledger_name ASC, l.id ASC";
  const [rows] = await runner.query(sql, params);

  // overdue per party (the Aging Report's bills and due-date rule)
  const bills = await aging.loadBills({ today, userIds: null }, runner);
  const od = new Map();
  for (const b of bills) {
    if (!(Number(b.days_overdue) > 0)) continue;
    const o = od.get(b.ledger_id) || { amount: 0, days: 0, bills: 0 };
    o.amount = r2(o.amount + Number(b.pending_amount || 0));
    o.days = Math.max(o.days, Number(b.days_overdue));
    o.bills += 1;
    od.set(b.ledger_id, o);
  }

  const areas = await loadTerritoryAreas(runner);
  const byTehsil = new Map();
  const byDistrict = new Map();
  for (const a of areas) {
    if (a.tehsil_id) byTehsil.set(Number(a.tehsil_id), a);
    else if (a.district_id) byDistrict.set(Number(a.district_id), a);
  }

  return rows.map((r) => {
    const limit = r2(r.credit_limit);
    const outstanding = r2(r.outstanding);
    const o = od.get(r.id) || { amount: 0, days: 0, bills: 0 };
    const t = (r.tehsil_id && byTehsil.get(Number(r.tehsil_id))) || (r.district_id && byDistrict.get(Number(r.district_id))) || null;
    return {
      ledger_id: r.id,
      ledger_name: r.ledger_name,
      status: r.ledger_status || "",
      contact: r.contact || "",
      state_id: r.state_id ? Number(r.state_id) : null,
      state: r.state_name || "",
      district_id: r.district_id ? Number(r.district_id) : null,
      district: r.district_name || "",
      area: r.area_name || "",
      territory_id: t ? Number(t.territory_id) : null,
      territory: t ? t.territory_name : "",
      employee_id: r.employee_under ? Number(r.employee_under) : null,
      employee: r.employee_name || "",
      credit_limit: limit,
      credit_days: Number(r.credit_days || 0),
      outstanding,
      available_credit: limit > 0 ? r2(limit - Math.max(outstanding, 0)) : null,
      utilization_pct: limit > 0 ? r2((Math.max(outstanding, 0) / limit) * 100) : null,
      over_limit: limit > 0 && outstanding > limit,
      overdue_amount: o.amount,
      overdue_days: o.days,
      overdue_bills: o.bills,
    };
  });
};

const GROUPS = {
  STATE: { key: "state_id", label: "state", none: "No state" },
  DISTRICT: { key: "district_id", label: "district", none: "No district" },
  AREA: { key: "area", label: "area", none: "No area" },
  TERRITORY: { key: "territory_id", label: "territory", none: "No territory" },
  EMPLOYEE: { key: "employee_id", label: "employee", none: "No employee" },
};

const groupKeyOf = (type, p) => {
  const g = GROUPS[type];
  const k = p[g.key];
  if (type === "AREA") return k ? String(k).trim().toLowerCase() : "";
  return k ? String(k) : (type === "STATE" || type === "DISTRICT") && p[g.label] ? `name:${String(p[g.label]).trim().toLowerCase()}` : "";
};

// grouped totals, biggest outstanding first
const groupParties = (type, parties) => {
  const g = GROUPS[type];
  const map = new Map();
  for (const p of parties) {
    const key = groupKeyOf(type, p);
    const label = p[g.label] || g.none;
    const x = map.get(key) || { key, label, parties: 0, credit_limit: 0, outstanding: 0, available_credit: 0, overdue_amount: 0, max_overdue_days: 0, over_limit: 0, overdue_parties: 0 };
    x.parties += 1;
    x.credit_limit = r2(x.credit_limit + p.credit_limit);
    x.outstanding = r2(x.outstanding + p.outstanding);
    x.available_credit = r2(x.available_credit + (p.available_credit || 0));
    x.overdue_amount = r2(x.overdue_amount + p.overdue_amount);
    x.max_overdue_days = Math.max(x.max_overdue_days, p.overdue_days);
    if (p.over_limit) x.over_limit += 1;
    if (p.overdue_amount > 0) x.overdue_parties += 1;
    map.set(key, x);
  }
  return [...map.values()].map((x) => ({ ...x, utilization_pct: x.credit_limit > 0 ? r2((Math.max(x.outstanding, 0) / x.credit_limit) * 100) : null }))
    .sort((a, b) => b.outstanding - a.outstanding || String(a.label).localeCompare(String(b.label)));
};

const summarize = (parties) => {
  const s = { parties: parties.length, credit_limit: 0, outstanding: 0, available_credit: 0, overdue_amount: 0, over_limit: 0, overdue_parties: 0, max_overdue_days: 0 };
  for (const p of parties) {
    s.credit_limit = r2(s.credit_limit + p.credit_limit);
    s.outstanding = r2(s.outstanding + p.outstanding);
    s.available_credit = r2(s.available_credit + (p.available_credit || 0));
    s.overdue_amount = r2(s.overdue_amount + p.overdue_amount);
    if (p.over_limit) s.over_limit += 1;
    if (p.overdue_amount > 0) s.overdue_parties += 1;
    s.max_overdue_days = Math.max(s.max_overdue_days, p.overdue_days);
  }
  s.utilization_pct = s.credit_limit > 0 ? r2((Math.max(s.outstanding, 0) / s.credit_limit) * 100) : null;
  return s;
};

module.exports = { GROUPS, loadParties, groupParties, groupKeyOf, summarize };

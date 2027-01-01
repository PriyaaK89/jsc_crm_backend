// utils/ledgerLocationFilter.js — NEW (31 Dec 2026)
// State / District filter of party ledgers that matches what the lists SHOW.
// The lists show the ledger's state text (ledgers.state) and district text (ledger_other_details.district).
// Older ledgers on live often have only that text (state_id / district_id empty), or ids that do not
// match the text, so a filter on the ids alone returned nothing although the same values were shown.
// A ledger now matches the chosen State / District when EITHER
//   - its id column is the chosen one, OR
//   - its text is the chosen one's name (ignoring case and spaces at the ends).
// CHANGED (31 Dec 2026, live fix): the ledger tables and the geo tables have different collations on live
// (utf8mb4_unicode_ci / utf8mb4_0900_ai_ci) and MySQL refuses to compare them ("Illegal mix of collations").
// Every compared text is therefore converted to ONE collation first (works on MySQL 5.7 and 8.0).
const COLL = "utf8mb4_unicode_ci";
const txt = (sql) => `CONVERT(${sql} USING utf8mb4) COLLATE ${COLL}`;
const norm = (sql) => `LOWER(TRIM(CONVERT(COALESCE(${sql}, '') USING utf8mb4))) COLLATE ${COLL}`;

// state of the ledger. `v` is the chosen state: "?" (a parameter) or a column such as "gs.id".
// Matches when its state id is it, OR its state text is its name, OR (CHANGED 31 Dec 2026, live data:
// most old dealers show only a district) the ledger has NO state at all and its district belongs to
// that state — its district id, or its district text when that name is used in ONE state only
// (e.g. "Pratapgarh" is in Rajasthan and Uttar Pradesh, so it says nothing about the state).
const stateMatchExpr = (l, v) =>
  `(${l}.state_id = ${v}
    OR ${norm(`${l}.state`)} = (SELECT ${norm("gsx.state_name")} FROM geo_states gsx WHERE gsx.id = ${v})
    OR (${l}.state_id IS NULL AND ${norm(`${l}.state`)} = ''
        AND (EXISTS (SELECT 1 FROM geo_districts gdy WHERE gdy.id = ${l}.district_id AND gdy.state_id = ${v})
             OR (${l}.district_id IS NULL AND EXISTS (
                  SELECT 1 FROM ledger_other_details lody
                    INNER JOIN geo_districts gdy2 ON ${norm("gdy2.district_name_english")} = ${norm("lody.district")}
                   WHERE lody.ledger_id = ${l}.id AND ${norm("lody.district")} <> '' AND gdy2.state_id = ${v}
                     AND NOT EXISTS (SELECT 1 FROM geo_districts gdz
                                      WHERE ${norm("gdz.district_name_english")} = ${norm("lody.district")} AND gdz.state_id <> gdy2.state_id))))))`;
const STATE_PARAMS = 4; // how many times the chosen state appears in stateMatchExpr
const stateMatchSql = (l = "l") => stateMatchExpr(l, "?");

// district of the ledger (id or the district text of its other details)
const districtMatchSql = (l = "l") =>
  `(${l}.district_id = ? OR EXISTS (
      SELECT 1 FROM ledger_other_details lodx
       WHERE lodx.ledger_id = ${l}.id
         AND ${norm("lodx.district")} <> ''
         AND ${norm("lodx.district")} = (SELECT ${norm("gdx.district_name_english")} FROM geo_districts gdx WHERE gdx.id = ?)))`;

// { sql: [..conditions], params } for the chosen ids (nothing chosen -> nothing added)
const locationConditions = ({ stateId, districtId } = {}, l = "l") => {
  const sql = [];
  const params = [];
  if (stateId) {
    sql.push(stateMatchSql(l));
    for (let i = 0; i < STATE_PARAMS; i++) params.push(stateId);
  }
  if (districtId) {
    sql.push(districtMatchSql(l));
    params.push(districtId, districtId);
  }
  return { sql, params };
};

// NEW (1 Jan 2027, Package 10): the same State / District filter for RETAILERS (customers table).
// A retailer keeps only text: customers.state and customers.district (no ids). It matches the chosen
// State when its state text is that state's name, OR it has no state text and its district text is a
// district of that state used in ONE state only (same rule as the ledgers above). It matches the chosen
// District when its district text is that district's name.
const customerStateMatchExpr = (c, v) =>
  `(${norm(`${c}.state`)} = (SELECT ${norm("gsc.state_name")} FROM geo_states gsc WHERE gsc.id = ${v})
    OR (${norm(`${c}.state`)} = '' AND ${norm(`${c}.district`)} <> '' AND EXISTS (
         SELECT 1 FROM geo_districts gdc WHERE ${norm("gdc.district_name_english")} = ${norm(`${c}.district`)} AND gdc.state_id = ${v}
            AND NOT EXISTS (SELECT 1 FROM geo_districts gdc2
                             WHERE ${norm("gdc2.district_name_english")} = ${norm(`${c}.district`)} AND gdc2.state_id <> gdc.state_id))))`;
const CUSTOMER_STATE_PARAMS = 2;
const customerDistrictMatchSql = (c = "c") =>
  `(${norm(`${c}.district`)} <> '' AND ${norm(`${c}.district`)} = (SELECT ${norm("gdd.district_name_english")} FROM geo_districts gdd WHERE gdd.id = ?))`;
const customerLocationConditions = ({ stateId, districtId } = {}, c = "c") => {
  const sql = [];
  const params = [];
  if (stateId) {
    sql.push(customerStateMatchExpr(c, "?"));
    for (let i = 0; i < CUSTOMER_STATE_PARAMS; i++) params.push(stateId);
  }
  if (districtId) {
    sql.push(customerDistrictMatchSql(c));
    params.push(districtId);
  }
  return { sql, params };
};

module.exports = {
  stateMatchSql, stateMatchExpr, districtMatchSql, locationConditions, norm, txt,
  customerStateMatchExpr, customerDistrictMatchSql, customerLocationConditions, // NEW (Package 10)
};
// Previous export: module.exports = { stateMatchSql, stateMatchExpr, districtMatchSql, locationConditions, norm, txt };

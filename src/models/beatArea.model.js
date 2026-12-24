// models/beatArea.model.js — NEW (Package C: Area-Based Beat Management, Dec 2026)
// Tehsils of a beat (table beat_areas, SQL C1) and the parties that lie in them.
//
// Where a party is:
//   distributor            -> its ledger's tehsil_id (ledgers.tehsil_id, the geo master id): exact.
//                             A distributor ledger without tehsil_id falls back to the name rule.
//   retailer / farmer      -> customers keep only free text (district, area, town). The party is in
//                             Tehsil T of District D when, ignoring case, spaces, "-" and ".",
//                             customers.district = D's name AND (customers.area or customers.town) = T's name.
// Parties that match no Tehsil of their District are listed by unmatchedParties() (read-only report),
// so the office can correct their district / area text.
//
// Everything checks the schema first: before SQL C1 is run, area features answer "not installed"
// and every classic beat keeps working exactly as before.
const db = require("../config/db");
const plan = require("./beatPlan.model");

// ------------------------------------------------------------------ schema probe
// A found table / column is remembered; a missing one is probed again after 60 s.
const probes = new Map();
const probe = async (key, sql) => {
  const p = probes.get(key);
  if (p && (p.ok || Date.now() - p.at < 60000)) return p.ok;
  let ok = false;
  try {
    await db.query(sql);
    ok = true;
  } catch (e) {
    ok = false;
  }
  probes.set(key, { ok, at: Date.now() });
  return ok;
};
const hasAreaSchema = () => probe("beat_areas", "SELECT id, beat_id, district_id, tehsil_id, sort_order FROM beat_areas LIMIT 0");
const hasStartEnd = () => probe("beats_start_end", "SELECT start_point, end_point FROM beats LIMIT 0");
const hasPartyAudit = () => probe("beat_parties_audit", "SELECT added_by, added_at FROM beat_parties LIMIT 0");
// NEW (Package U, SQL U1): beat_areas with levels, territory link, LEGACY / STANDARD rule and
// soft removal. Before U1 every row is a LEGACY tehsil row and everything works as in Package T.
const hasAreaV2 = () =>
  probe("beat_areas_v2", "SELECT area_level, village_id, territory_id, area_rule, removed_at, removed_by FROM beat_areas LIMIT 0");

// ------------------------------------------------------------------ name matching
// LOWER + remove spaces, "-" and "." (MySQL and SQLite both have LOWER / REPLACE / TRIM / COALESCE)

const normText = (s) => String(s || "").trim().toLowerCase().replace(/[\s.-]+/g, "");
// force one collation so customers (unicode_ci) and geo_* tables (general_ci) can be compared
const NORM = (expr) =>
  `LOWER(REPLACE(REPLACE(REPLACE(TRIM(COALESCE(${expr}, '')), ' ', ''), '-', ''), '.', '')) COLLATE utf8mb4_unicode_ci`;

// a customer c (with its distributor ledger dl LEFT JOINed) lies in one of the Tehsils "IN (?)"
const AREA_MATCH = `EXISTS (
  SELECT 1 FROM geo_tehsils gt
  JOIN geo_districts gd ON gd.id = gt.district_id
  WHERE gt.id IN (?) AND (
        (c.type = 'distributor' AND dl.tehsil_id = gt.id)
     OR ((c.type <> 'distributor' OR dl.id IS NULL OR dl.tehsil_id IS NULL)
         AND ${NORM("gt.tehsil_name")} <> ''
         AND ${NORM("c.district")} = ${NORM("gd.district_name_english")}
         AND (${NORM("c.area")} = ${NORM("gt.tehsil_name")} OR ${NORM("c.town")} = ${NORM("gt.tehsil_name")}))
  ))`;

// ------------------------------------------------------------------ areas of beats
// [{ district_id, tehsil_id }] -> validated rows with names, in the given order.
// Throws { status: 400 } on unknown ids or a Tehsil that is not in the given District.
const resolveAreas = async (areas) => {
  if (!areas.length) return [];
  const tehsilIds = [...new Set(areas.map((a) => a.tehsil_id))];
  const [rows] = await db.query(
    `SELECT t.id AS tehsil_id, t.tehsil_name, t.district_id, d.district_name_english AS district_name
     FROM geo_tehsils t
     JOIN geo_districts d ON d.id = t.district_id
     WHERE t.id IN (?)`,
    [tehsilIds],
  );
  const byId = new Map(rows.map((r) => [Number(r.tehsil_id), r]));
  const seen = new Set();
  const out = [];
  for (const a of areas) {
    const r = byId.get(a.tehsil_id);
    if (!r) throw Object.assign(new Error(`Tehsil ${a.tehsil_id} not found`), { status: 400 });
    if (a.district_id && Number(r.district_id) !== a.district_id) {
      throw Object.assign(new Error(`${r.tehsil_name} is not in the selected district`), { status: 400 });
    }
    if (seen.has(a.tehsil_id)) continue;
    seen.add(a.tehsil_id);
    out.push({
      district_id: Number(r.district_id),
      district_name: r.district_name || "",
      tehsil_id: Number(r.tehsil_id),
      tehsil_name: r.tehsil_name || "",
    });
  }
  return out;
};

// Map beatId -> [{ district_id, district_name, tehsil_id, tehsil_name, sort_order }]
// CHANGED (Package U): after SQL U1 only ACTIVE rows (removed_at IS NULL), each also with
// { id, level, village_id, village_name, territory_id, territory_name, rule }. Before U1 the rows
// are returned as before, marked level "tehsil" / rule "LEGACY".
const getAreasForBeats = async (beatIds, runner = db) => {
  const map = new Map();
  if (!beatIds.length || !(await hasAreaSchema())) return map;
  if (await hasAreaV2()) {
    const [rows2] = await runner.query(
      `SELECT ba.id, ba.beat_id, ba.area_level, ba.district_id, ba.tehsil_id, ba.village_id, ba.territory_id,
              ba.area_rule, ba.sort_order,
              d.district_name_english AS district_name, d.state_id, t.tehsil_name, v.village_name,
              tr.name AS territory_name
       FROM beat_areas ba
       LEFT JOIN geo_districts d ON d.id = ba.district_id
       LEFT JOIN geo_tehsils t ON t.id = ba.tehsil_id
       LEFT JOIN geo_villages v ON v.id = ba.village_id
       LEFT JOIN area_territories tr ON tr.id = ba.territory_id
       WHERE ba.beat_id IN (?) AND ba.removed_at IS NULL
       ORDER BY ba.beat_id ASC, ba.sort_order ASC, ba.id ASC`,
      [beatIds],
    );
    for (const r of rows2) {
      const id = Number(r.beat_id);
      if (!map.has(id)) map.set(id, []);
      map.get(id).push(shapeAreaRow(r));
    }
    return map;
  }
  const [rows] = await runner.query(
    `SELECT ba.beat_id, ba.district_id, ba.tehsil_id, ba.sort_order,
            d.district_name_english AS district_name, t.tehsil_name
     FROM beat_areas ba
     LEFT JOIN geo_districts d ON d.id = ba.district_id
     LEFT JOIN geo_tehsils t ON t.id = ba.tehsil_id
     WHERE ba.beat_id IN (?)
     ORDER BY ba.beat_id ASC, ba.sort_order ASC, ba.id ASC`,
    [beatIds],
  );
  for (const r of rows) {
    const id = Number(r.beat_id);
    if (!map.has(id)) map.set(id, []);
    map.get(id).push({
      district_id: Number(r.district_id),
      district_name: r.district_name || "",
      tehsil_id: Number(r.tehsil_id),
      tehsil_name: r.tehsil_name || "",
      sort_order: Number(r.sort_order) || 0,
      // NEW (Package U): the same shape as after SQL U1
      id: null,
      level: "tehsil",
      village_id: null,
      village_name: "",
      territory_id: null,
      territory_name: "",
      rule: "LEGACY",
    });
  }
  return map;
};

// NEW (Package U): one active beat_areas row (SQL U1) in the shape used everywhere
const shapeAreaRow = (r) => ({
  id: Number(r.id),
  level: String(r.area_level || "TEHSIL").toLowerCase(),
  state_id: r.state_id === null || r.state_id === undefined ? null : Number(r.state_id),
  district_id: Number(r.district_id),
  district_name: r.district_name || "",
  tehsil_id: r.tehsil_id === null || r.tehsil_id === undefined ? null : Number(r.tehsil_id),
  tehsil_name: r.tehsil_name || "",
  village_id: r.village_id === null || r.village_id === undefined ? null : Number(r.village_id),
  village_name: r.village_name || "",
  territory_id: r.territory_id === null || r.territory_id === undefined ? null : Number(r.territory_id),
  territory_name: r.territory_name || "",
  rule: r.area_rule === "STANDARD" ? "STANDARD" : "LEGACY",
  sort_order: Number(r.sort_order) || 0,
});

const getAreas = async (beatId, runner = db) => (await getAreasForBeats([beatId], runner)).get(Number(beatId)) || [];

// NEW (Package U): save a beat's areas after SQL U1, inside the caller's transaction.
//   standardRows  : the wanted STANDARD rows (already authorised + normalised)
//   keepLegacyIds : ids of the beat's active LEGACY rows to keep exactly as they are
// Active rows that are not wanted any more are SOFT-REMOVED (removed_at / removed_by): nothing is
// deleted. A wanted row that already exists (same area, same source, STANDARD) is left untouched.
// Returns { added, removed, kept }.
const saveBeatAreas = async (conn, beatId, { standardRows, keepLegacyIds = [] }, userId) => {
  const [current] = await conn.query(
    `SELECT id, area_level, district_id, tehsil_id, village_id, territory_id, area_rule, sort_order
       FROM beat_areas WHERE beat_id = ? AND removed_at IS NULL FOR UPDATE`,
    [beatId],
  );
  const keyOf = (r) => `${Number(r.district_id)}-${Number(r.tehsil_id) || 0}-${Number(r.village_id) || 0}`;
  const keepLegacy = new Set(keepLegacyIds.map(Number));
  const wanted = new Map(standardRows.map((r) => [keyOf(r), r]));
  const removeIds = [];
  const untouched = new Set();
  for (const c of current) {
    if (c.area_rule !== "STANDARD") {
      if (keepLegacy.has(Number(c.id))) untouched.add(keyOf(c));
      else removeIds.push(Number(c.id));
      continue;
    }
    const w = wanted.get(keyOf(c));
    const sameSource = w && (Number(w.territory_id) || 0) === (Number(c.territory_id) || 0)
      && String(w.level).toUpperCase() === String(c.area_level).toUpperCase();
    if (sameSource) untouched.add(keyOf(c));
    else removeIds.push(Number(c.id));
  }
  // remove first: frees the unique active key for a row that moves to another source
  if (removeIds.length) {
    await conn.query(
      "UPDATE beat_areas SET removed_at = NOW(), removed_by = ? WHERE id IN (?) AND removed_at IS NULL",
      [userId || null, removeIds],
    );
  }
  const maxSort = current.reduce((m, r) => Math.max(m, Number(r.sort_order) || 0), 0);
  let sort = maxSort;
  let added = 0;
  for (const r of standardRows) {
    if (untouched.has(keyOf(r))) continue;
    sort += 1;
    await conn.query(
      `INSERT INTO beat_areas
         (beat_id, area_level, district_id, tehsil_id, village_id, territory_id, area_rule, sort_order, created_by)
       VALUES (?, ?, ?, ?, ?, ?, 'STANDARD', ?, ?)`,
      [beatId, String(r.level).toUpperCase(), r.district_id, r.tehsil_id || null, r.village_id || null,
        r.territory_id || null, sort, userId || null],
    );
    added += 1;
  }
  return { added, removed: removeIds.length, kept: untouched.size };
};

// NEW (Package U): distributors whose LEDGER area lies in these (STANDARD) beat rows.
// Exact geo-master ids only (ledgers.district_id / tehsil_id / village_id); no text, no GPS.
const ledgerInRowsSql = (rows, alias = "dl") => {
  const d = rows.filter((r) => r.level === "district").map((r) => r.district_id);
  const t = rows.filter((r) => r.level === "tehsil").map((r) => r.tehsil_id);
  const v = rows.filter((r) => r.level === "village").map((r) => r.village_id);
  const parts = [];
  const params = [];
  if (d.length) { parts.push(`${alias}.district_id IN (?)`); params.push(d); }
  if (t.length) { parts.push(`${alias}.tehsil_id IN (?)`); params.push(t); }
  if (v.length) { parts.push(`${alias}.village_id IN (?)`); params.push(v); }
  return parts.length ? { sql: `(${parts.join(" OR ")})`, params } : { sql: "1 = 0", params: [] };
};

// customers.id + ledger ids of the distributors in these rows (ledgers without a customer row too)
const distributorSetsInRows = async (rows, runner = db) => {
  if (!rows.length) return { customerIds: [], ledgerIds: [] };
  const m = ledgerInRowsSql(rows, "dl");
  const [ls] = await runner.query(`SELECT dl.id FROM ledgers dl WHERE ${m.sql}`, m.params);
  const ledgerIds = ls.map((r) => Number(r.id));
  if (!ledgerIds.length) return { customerIds: [], ledgerIds: [] };
  const [cs] = await runner.query(
    "SELECT c.id FROM customers c WHERE c.type = 'distributor' AND c.distributor_ledger_id IN (?)",
    [ledgerIds],
  );
  return { customerIds: cs.map((r) => Number(r.id)), ledgerIds };
};

const isDistributorInRows = async (customerId, rows, runner = db) => {
  if (!customerId || !rows.length) return false;
  const m = ledgerInRowsSql(rows, "dl");
  const [r] = await runner.query(
    `SELECT 1 FROM customers c JOIN ledgers dl ON dl.id = c.distributor_ledger_id
      WHERE c.id = ? AND c.type = 'distributor' AND ${m.sql} LIMIT 1`,
    [customerId, ...m.params],
  );
  return r.length > 0;
};

// distributors among partyIds whose ledger HAS an area but lies outside these rows (save check)
const distributorsOutsideRows = async (partyIds, rows, runner = db) => {
  if (!partyIds.length) return [];
  const m = ledgerInRowsSql(rows, "dl");
  const [r] = await runner.query(
    `SELECT c.id, ${plan.PARTY_NAME} AS name
       FROM customers c JOIN ledgers dl ON dl.id = c.distributor_ledger_id
      WHERE c.id IN (?) AND c.type = 'distributor'
        AND (dl.district_id IS NOT NULL OR dl.tehsil_id IS NOT NULL OR dl.village_id IS NOT NULL)
        AND NOT ${m.sql}`,
    [partyIds, ...m.params],
  );
  return r;
};

// distributors of these rows for lists (attendance screen, Manage Beats "area parties")
const listDistributorsInRows = async (rows, { search = "", limit = 300, offset = 0 } = {}, runner = db) => {
  if (!rows.length) return { rows: [], total: 0 };
  const m = ledgerInRowsSql(rows, "dl");
  const where = ["c.type = 'distributor'", m.sql];
  const params = [...m.params];
  if (search) {
    where.push("(c.name LIKE ? OR c.firm_name LIKE ? OR c.contact_number LIKE ?)");
    const s = `%${search}%`;
    params.push(s, s, s);
  }
  const [list] = await runner.query(
    `SELECT c.id, c.type, c.distributor_ledger_id AS ledger_id, ${plan.PARTY_NAME} AS display_name,
            c.name AS person, c.area, c.town, c.district, c.contact_number AS contact
       FROM customers c JOIN ledgers dl ON dl.id = c.distributor_ledger_id
      WHERE ${where.join(" AND ")}
      ORDER BY display_name ASC LIMIT ? OFFSET ?`,
    [...params, Number(limit), Number(offset)],
  );
  const [[cnt]] = await runner.query(
    `SELECT COUNT(*) AS total FROM customers c JOIN ledgers dl ON dl.id = c.distributor_ledger_id WHERE ${where.join(" AND ")}`,
    params,
  );
  return { rows: list, total: Number(cnt.total) || 0 };
};

// replaces the Tehsils of a beat inside the caller's transaction (conn)
const replaceAreas = async (conn, beatId, areas, userId) => {
  await conn.query("DELETE FROM beat_areas WHERE beat_id = ?", [beatId]);
  for (let i = 0; i < areas.length; i++) {
    await conn.query(
      `INSERT INTO beat_areas (beat_id, district_id, tehsil_id, sort_order, created_by)
       VALUES (?, ?, ?, ?, ?)`,
      [beatId, areas[i].district_id, areas[i].tehsil_id, i + 1, userId || null],
    );
  }
};

// start / end point (beats.start_point, beats.end_point) inside the caller's transaction
const saveStartEnd = async (conn, beatId, { startPoint, endPoint }) => {
  await conn.query("UPDATE beats SET start_point = ?, end_point = ? WHERE id = ?", [
    startPoint || null,
    endPoint || null,
    beatId,
  ]);
};

const getStartEnd = async (beatIds) => {
  const map = new Map();
  if (!beatIds.length || !(await hasStartEnd())) return map;
  const [rows] = await db.query("SELECT id, start_point, end_point FROM beats WHERE id IN (?)", [beatIds]);
  for (const r of rows) map.set(Number(r.id), { start_point: r.start_point || "", end_point: r.end_point || "" });
  return map;
};

// ------------------------------------------------------------------ parties in areas
const typeFilter = (type, where, params) => {
  if (["distributor", "retailer", "farmer"].includes(type)) {
    where.push("c.type = ?");
    params.push(type);
  }
};
const searchFilter = (search, where, params) => {
  if (!search) return;
  where.push(`(c.name LIKE ? OR c.firm_name LIKE ? OR c.contact_number LIKE ?
     OR c.area LIKE ? OR c.town LIKE ? OR c.district LIKE ?)`);
  const s = `%${search}%`;
  params.push(s, s, s, s, s, s);
};

// parties lying in these Tehsils (any owner) — the area beat party picker
const searchAreaParties = async ({ tehsilIds, search, type, limit, offset }) => {
  if (!tehsilIds.length) return { rows: [], total: 0 };
  const where = [AREA_MATCH];
  const params = [tehsilIds];
  typeFilter(type, where, params);
  searchFilter(search, where, params);
  const [rows] = await db.query(
    `SELECT c.id, c.type, ${plan.PARTY_NAME} AS display_name, c.name AS person,
            c.area, c.town, c.district, c.contact_number AS contact,
            eu.name AS owner_name
     ${plan.PARTY_FROM}
     WHERE ${where.join(" AND ")}
     ORDER BY display_name ASC
     LIMIT ? OFFSET ?`,
    [...params, Number(limit), Number(offset)],
  );
  const [[countRow]] = await db.query(
    `SELECT COUNT(*) AS total ${plan.PARTY_FROM} WHERE ${where.join(" AND ")}`,
    params,
  );
  return { rows, total: Number(countRow.total) || 0 };
};

// how many of these parties lie in the Tehsils (all of them must)
const countPartiesInAreas = async (partyIds, tehsilIds) => {
  if (!partyIds.length) return 0;
  if (!tehsilIds.length) return 0;
  const [[row]] = await db.query(
    `SELECT COUNT(*) AS c ${plan.PARTY_FROM} WHERE c.id IN (?) AND ${AREA_MATCH}`,
    [partyIds, tehsilIds],
  );
  return Number(row.c) || 0;
};

// the ones that do NOT lie in the Tehsils (for a clear error message)
const partiesOutsideAreas = async (partyIds, tehsilIds) => {
  if (!partyIds.length) return [];
  const [rows] = await db.query(
    `SELECT c.id, ${plan.PARTY_NAME} AS name ${plan.PARTY_FROM}
     WHERE c.id IN (?) AND NOT ${AREA_MATCH}`,
    [partyIds, tehsilIds.length ? tehsilIds : [0]],
  );
  return rows;
};

// ------------------------------------------------------------------ adding parties
// Appends parties to a beat (never removes). Skips ones already in it. Returns the ids added.
// CHANGED (Package U): the body is appendPartiesTx(conn, ...) so a conversion can add parties in
// its own transaction; appendParties itself works exactly as before.
const appendParties = async (beatId, partyIds, addedBy) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const added = await appendPartiesTx(conn, beatId, partyIds, addedBy);
    await conn.commit();
    return added;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
};

// NEW (Package U): run fn(conn) in one transaction
const withTx = async (fn) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
};

const appendPartiesTx = async (conn, beatId, partyIds, addedBy) => {
  const audit = await hasPartyAudit();
  {
    const [existing] = await conn.query("SELECT customer_id FROM beat_parties WHERE beat_id = ?", [beatId]);
    const have = new Set(existing.map((r) => Number(r.customer_id)));
    const [[seq]] = await conn.query(
      "SELECT COALESCE(MAX(sequence_no), 0) AS last_no FROM beat_parties WHERE beat_id = ?",
      [beatId],
    );
    let next = Number(seq.last_no) || 0;
    const added = [];
    for (const id of partyIds) {
      if (have.has(id)) continue;
      next += 1;
      if (audit) {
        await conn.query(
          `INSERT INTO beat_parties (beat_id, customer_id, ledger_id, sequence_no, added_by, added_at)
           SELECT ?, c.id, c.distributor_ledger_id, ?, ?, NOW() FROM customers c WHERE c.id = ?`,
          [beatId, next, addedBy, id],
        );
      } else {
        await conn.query(
          `INSERT INTO beat_parties (beat_id, customer_id, ledger_id, sequence_no)
           SELECT ?, c.id, c.distributor_ledger_id, ? FROM customers c WHERE c.id = ?`,
          [beatId, next, id],
        );
      }
      have.add(id);
      added.push(id);
    }
    return added;
  }
};

// Map customerId -> { added_by, added_by_name, added_at } for one beat
const getPartyAudit = async (beatId) => {
  const map = new Map();
  if (!(await hasPartyAudit())) return map;
  const [rows] = await db.query(
    `SELECT bp.customer_id, bp.added_by, u.name AS added_by_name,
            DATE_FORMAT(bp.added_at, '%Y-%m-%d %H:%i:%s') AS added_at
     FROM beat_parties bp
     LEFT JOIN users u ON u.id = bp.added_by
     WHERE bp.beat_id = ?`,
    [beatId],
  );
  for (const r of rows) {
    map.set(Number(r.customer_id), {
      added_by: r.added_by == null ? null : Number(r.added_by),
      added_by_name: r.added_by_name || "",
      added_at: r.added_at || null,
    });
  }
  return map;
};

// ------------------------------------------------------------------ report
// Parties of one District whose area / town text matches none of its Tehsils (and distributors of
// that District whose ledger has no tehsil_id and no name match). scopeIds = null -> everybody.
const unmatchedParties = async ({ districtId, scopeIds, limit, offset }) => {
  const [[district]] = await db.query(
    "SELECT id, district_name_english AS name FROM geo_districts WHERE id = ?",
    [districtId],
  );
  if (!district) return null;
  const where = [
    `(${NORM("c.district")} = ? OR (c.type = 'distributor' AND dl.district_id = ?))`,
    `NOT (c.type = 'distributor' AND dl.tehsil_id IS NOT NULL)`,
    `NOT EXISTS (SELECT 1 FROM geo_tehsils gt WHERE gt.district_id = ?
                   AND ${NORM("gt.tehsil_name")} <> ''
                   AND (${NORM("c.area")} = ${NORM("gt.tehsil_name")} OR ${NORM("c.town")} = ${NORM("gt.tehsil_name")}))`,
  ];
  const params = [normText(district.name), districtId, districtId];
  if (scopeIds) {
    where.push(plan.PARTY_SCOPE);
    params.push(...plan.scopeParams(scopeIds));
  }
  const [rows] = await db.query(
    `SELECT c.id, c.type, ${plan.PARTY_NAME} AS display_name, c.name AS person,
            c.area, c.town, c.district, c.contact_number AS contact, eu.name AS owner_name
     ${plan.PARTY_FROM}
     WHERE ${where.join(" AND ")}
     ORDER BY c.type ASC, display_name ASC
     LIMIT ? OFFSET ?`,
    [...params, Number(limit), Number(offset)],
  );
  const [[countRow]] = await db.query(
    `SELECT COUNT(*) AS total ${plan.PARTY_FROM} WHERE ${where.join(" AND ")}`,
    params,
  );
  return { district: { id: Number(district.id), name: district.name }, rows, total: Number(countRow.total) || 0 };
};

// every active user id (Admin assigns beats to anybody)
const getAllActiveUserIds = async () => {
  const [rows] = await db.query("SELECT id FROM users WHERE is_active = 1");
  return rows.map((r) => Number(r.id));
};

// ------------------------------------------------------------------ NEW (Package T, 22 Dec 2026)
// The parties that lie in a beat's area (its Tehsils), using the same AREA_MATCH rule as
// Manage Beats. Used by attendance (list of the area's parties) and by the visit check.
const AREA_FROM = `
  FROM customers c
  LEFT JOIN ledgers dl ON dl.id = c.distributor_ledger_id`;

// Tehsil ids of one beat (empty before SQL C1, or for a classic beat)
// CHANGED (Package U): after SQL U1 only the ACTIVE LEGACY rows: these alone keep the old
// tehsil rule (AREA_MATCH). STANDARD rows never use it - see getBeatAreaRows().
const getBeatTehsilIds = async (beatId, runner = db) => {
  if (!beatId || !(await hasAreaSchema())) return [];
  if (await hasAreaV2()) {
    const [rows2] = await runner.query(
      `SELECT tehsil_id FROM beat_areas
        WHERE beat_id = ? AND removed_at IS NULL AND area_rule = 'LEGACY' AND tehsil_id IS NOT NULL
        ORDER BY sort_order ASC, id ASC`,
      [beatId],
    );
    return rows2.map((r) => Number(r.tehsil_id)).filter((v) => v > 0);
  }
  const [rows] = await runner.query(
    "SELECT tehsil_id FROM beat_areas WHERE beat_id = ? ORDER BY sort_order ASC, id ASC",
    [beatId],
  );
  return rows.map((r) => Number(r.tehsil_id)).filter((v) => v > 0);
};

// NEW (Package U): all active rows of one beat (LEGACY + STANDARD), [] for a classic beat
const getBeatAreaRows = async (beatId, runner = db) => getAreas(beatId, runner);

// customers.id and distributor ledger ids of every party in these Tehsils
const areaPartyIdSets = async (tehsilIds, runner = db) => {
  if (!tehsilIds.length) return { customerIds: [], ledgerIds: [] };
  const [rows] = await runner.query(
    `SELECT c.id, c.type, c.distributor_ledger_id AS ledger_id ${AREA_FROM} WHERE ${AREA_MATCH}`,
    [tehsilIds],
  );
  return {
    customerIds: rows.map((r) => Number(r.id)),
    ledgerIds: rows
      .filter((r) => r.type === "distributor" && r.ledger_id !== null && r.ledger_id !== undefined)
      .map((r) => Number(r.ledger_id)),
  };
};

// is this one customer in these Tehsils?
const isPartyInAreas = async (customerId, tehsilIds, runner = db) => {
  if (!customerId || !tehsilIds.length) return false;
  const [rows] = await runner.query(
    `SELECT 1 ${AREA_FROM} WHERE c.id = ? AND ${AREA_MATCH} LIMIT 1`,
    [customerId, tehsilIds],
  );
  return rows.length > 0;
};

// for the attendance screen: the area's parties (first `limit` by name) + counts per type
const listAreaPartiesForAttendance = async (tehsilIds, limit = 300) => {
  if (!tehsilIds.length) return { parties: [], total: 0, counts: { distributor: 0, retailer: 0, farmer: 0 } };
  const [rows] = await db.query(
    `SELECT c.id, c.type, c.distributor_ledger_id AS ledger_id, ${plan.PARTY_NAME} AS name,
            c.area, c.town, c.district
     ${AREA_FROM}
     WHERE ${AREA_MATCH}
     ORDER BY c.type ASC, name ASC`,
    [tehsilIds],
  );
  const counts = { distributor: 0, retailer: 0, farmer: 0 };
  for (const r of rows) counts[r.type] = (counts[r.type] || 0) + 1;
  return {
    total: rows.length,
    counts,
    parties: rows.slice(0, limit).map((r) => ({
      id: Number(r.id),
      type: r.type,
      ledger_id: r.ledger_id === null || r.ledger_id === undefined ? null : Number(r.ledger_id),
      name: r.name,
      place: [r.area || r.town, r.district].filter(Boolean).join(", "),
    })),
  };
};

module.exports = {
  // NEW (Package U)
  hasAreaV2,
  withTx,
  appendPartiesTx,
  shapeAreaRow,
  saveBeatAreas,
  getBeatAreaRows,
  ledgerInRowsSql,
  distributorSetsInRows,
  isDistributorInRows,
  distributorsOutsideRows,
  listDistributorsInRows,
  getBeatTehsilIds,
  areaPartyIdSets,
  isPartyInAreas,
  listAreaPartiesForAttendance,
  hasAreaSchema,
  hasStartEnd,
  hasPartyAudit,
  normText,
  AREA_MATCH,
  resolveAreas,
  getAreasForBeats,
  getAreas,
  replaceAreas,
  saveStartEnd,
  getStartEnd,
  searchAreaParties,
  countPartiesInAreas,
  partiesOutsideAreas,
  appendParties,
  getPartyAudit,
  unmatchedParties,
  getAllActiveUserIds,
};

// models/beatAuthorization.model.js — NEW (Package U, 24 Dec 2026)
// R1 "territory authorisation": WHICH AREAS AN EMPLOYEE MAY WORK IN.
//
// The only source is Assign Area: the employee's ACTIVE rows in employee_collection_areas.
//   * named territory rows  (territory_id set; the territory must be active)
//   * unnamed (manual) rows (territory_id NULL)
// A row is a grant at its own level: state | district | tehsil | village (parents are stored on
// every row by Assign Area). Nothing here reads GPS, visits or customer text.
//
// Used by:
//   * Create / Edit Beat (CRM + APK): the area sources, the District -> Tehsil -> Village tree,
//     the villages of one tehsil, and normaliseBeatAreas() which turns a selection into beat_areas
//     rows that never cover more than the employee holds.
//   * the beat check of visits (only to know whether a STANDARD beat area is STILL authorised).
//   * Assign Area: the same containment rules for "no overlap within one employee".
const db = require("../config/db");

const LEVELS = ["state", "district", "tehsil", "village"];
const RANK = { state: 0, district: 1, tehsil: 2, village: 3 };
const COL = { state: "state_id", district: "district_id", tehsil: "tehsil_id", village: "village_id" };

const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));

class AuthError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

// ------------------------------------------------------------------ containment
// level of a row that carries state_id / district_id / tehsil_id / village_id
const levelOfRow = (r) => {
  if (num(r.village_id)) return "village";
  if (num(r.tehsil_id)) return "tehsil";
  if (num(r.district_id)) return "district";
  return "state";
};

// does area a contain area b (or equal it)? both carry their parent ids
const covers = (a, b) => {
  const la = a.level || levelOfRow(a);
  const lb = b.level || levelOfRow(b);
  if (RANK[la] > RANK[lb]) return false;
  const col = COL[la];
  const av = num(a[col]);
  return av !== null && av === num(b[col]);
};

const overlaps = (a, b) => covers(a, b) || covers(b, a);

// "district:5", "tehsil:101", "village:9001"
const keyOf = (a) => {
  const l = a.level || levelOfRow(a);
  return `${l}:${num(a[COL[l]])}`;
};

const labelOf = (a) => {
  const l = a.level || levelOfRow(a);
  if (l === "state") return a.state_name || `State ${a.state_id}`;
  if (l === "district") return `${a.district_name || a.district_id} (whole district)`;
  if (l === "tehsil") return `${a.district_name || a.district_id} / ${a.tehsil_name || a.tehsil_id}`;
  return `${a.district_name || a.district_id} / ${a.tehsil_name || a.tehsil_id} / ${a.village_name || a.village_id}`;
};

// ------------------------------------------------------------------ grants (active Assign Area rows)
const GRANT_SELECT = `
  SELECT e.id, e.employee_id, e.state_id, e.district_id, e.tehsil_id, e.village_id,
         e.territory_id, tr.name AS territory_name,
         s.state_name, d.district_name_english AS district_name, t.tehsil_name, v.village_name
    FROM employee_collection_areas e
    LEFT JOIN area_territories tr ON tr.id = e.territory_id
    LEFT JOIN geo_states s ON s.id = e.state_id
    LEFT JOIN geo_districts d ON d.id = e.district_id
    LEFT JOIN geo_tehsils t ON t.id = e.tehsil_id
    LEFT JOIN geo_villages v ON v.id = e.village_id`;

const shapeGrant = (r) => {
  const g = {
    id: Number(r.id),
    employee_id: Number(r.employee_id),
    state_id: num(r.state_id),
    district_id: num(r.district_id),
    tehsil_id: num(r.tehsil_id),
    village_id: num(r.village_id),
    territory_id: num(r.territory_id),
    territory_name: r.territory_name || null,
    state_name: r.state_name || "",
    district_name: r.district_name || "",
    tehsil_name: r.tehsil_name || "",
    village_name: r.village_name || "",
  };
  g.level = levelOfRow(g);
  return g;
};

// every active grant of one employee (a named territory only while it is active)
const getGrants = async (employeeId, runner = db) => {
  const [rows] = await runner.query(
    `${GRANT_SELECT}
      WHERE e.employee_id = ? AND e.is_active = 1
        AND (e.territory_id IS NULL OR tr.is_active = 1)
      ORDER BY e.territory_id IS NULL, tr.name, s.state_name, d.district_name_english, t.tehsil_name, v.village_name`,
    [employeeId],
  );
  return rows.map(shapeGrant);
};

// "unnamed" | territory id  ->  the grants of that source
const grantsOfSource = (grants, territoryId) =>
  grants.filter((g) => (territoryId ? g.territory_id === territoryId : g.territory_id === null));

const sourceLevel = (list) => {
  const levels = [...new Set(list.map((g) => g.level))];
  return levels.length === 1 ? levels[0] : levels.length ? "mixed" : null;
};

// the area sources of an employee: his named territories + one "unnamed" entry
const listSources = (grants) => {
  const named = new Map();
  for (const g of grants) {
    if (!g.territory_id) continue;
    if (!named.has(g.territory_id)) named.set(g.territory_id, { territory_id: g.territory_id, name: g.territory_name, grants: [] });
    named.get(g.territory_id).grants.push(g);
  }
  const unnamed = grantsOfSource(grants, null);
  return {
    sources: [...named.values()].map((s) => ({
      territory_id: s.territory_id,
      name: s.name,
      level: sourceLevel(s.grants),
      area_count: s.grants.length,
      districts: [...new Set(s.grants.map((g) => g.district_name || g.state_name).filter(Boolean))],
    })),
    unnamed: unnamed.length
      ? {
        territory_id: null,
        name: "Unnamed assigned areas",
        level: sourceLevel(unnamed),
        area_count: unnamed.length,
        districts: [...new Set(unnamed.map((g) => g.district_name || g.state_name).filter(Boolean))],
      }
      : null,
  };
};

// ------------------------------------------------------------------ the tree of one source
// { districts: [{ id, name, state_id, whole, tehsils: [{ id, name, whole, village_count, villages_all }] }] }
//   whole        = the employee holds the whole district / tehsil
//   villages_all = all villages of the tehsil are authorised (else only village_count of them)
const buildTree = async (sourceGrants, runner = db) => {
  const stateIds = sourceGrants.filter((g) => g.level === "state").map((g) => g.state_id);
  const wholeDistrictIds = new Set(sourceGrants.filter((g) => g.level === "district").map((g) => g.district_id));
  const wholeTehsilIds = new Set(sourceGrants.filter((g) => g.level === "tehsil").map((g) => g.tehsil_id));
  const villageGrants = sourceGrants.filter((g) => g.level === "village");

  // districts: of the granted states (whole), granted districts (whole), parents of tehsils / villages
  const districtIds = new Set([
    ...wholeDistrictIds,
    ...sourceGrants.filter((g) => g.level === "tehsil" || g.level === "village").map((g) => g.district_id),
  ]);
  if (stateIds.length) {
    const [ds] = await runner.query("SELECT id FROM geo_districts WHERE state_id IN (?)", [stateIds]);
    for (const d of ds) {
      districtIds.add(Number(d.id));
      wholeDistrictIds.add(Number(d.id));
    }
  }
  if (!districtIds.size) return { districts: [] };

  const [drows] = await runner.query(
    `SELECT d.id, d.district_name_english AS name, d.state_id, s.state_name
       FROM geo_districts d LEFT JOIN geo_states s ON s.id = d.state_id
      WHERE d.id IN (?) ORDER BY d.district_name_english`,
    [[...districtIds]],
  );

  // tehsils: all of the whole districts + the granted tehsils + parents of granted villages
  const wholeD = [...wholeDistrictIds];
  const partTehsilIds = new Set([...wholeTehsilIds, ...villageGrants.map((g) => g.tehsil_id)]);
  const tehsilRows = [];
  if (wholeD.length) {
    const [t1] = await runner.query(
      "SELECT id, tehsil_name AS name, district_id FROM geo_tehsils WHERE district_id IN (?) ORDER BY tehsil_name",
      [wholeD],
    );
    tehsilRows.push(...t1);
  }
  const extraT = [...partTehsilIds].filter((id) => !tehsilRows.some((t) => Number(t.id) === id));
  if (extraT.length) {
    const [t2] = await runner.query(
      "SELECT id, tehsil_name AS name, district_id FROM geo_tehsils WHERE id IN (?) ORDER BY tehsil_name",
      [extraT],
    );
    tehsilRows.push(...t2);
  }

  // village counts of the fully authorised tehsils (whole district or whole tehsil)
  const fullTehsilIds = tehsilRows
    .filter((t) => wholeDistrictIds.has(Number(t.district_id)) || wholeTehsilIds.has(Number(t.id)))
    .map((t) => Number(t.id));
  const fullCounts = new Map();
  if (fullTehsilIds.length) {
    const [vc] = await runner.query(
      "SELECT tehsil_id, COUNT(*) AS n FROM geo_villages WHERE tehsil_id IN (?) GROUP BY tehsil_id",
      [fullTehsilIds],
    );
    for (const r of vc) fullCounts.set(Number(r.tehsil_id), Number(r.n) || 0);
  }
  const grantedVillages = new Map();
  for (const g of villageGrants) grantedVillages.set(g.tehsil_id, (grantedVillages.get(g.tehsil_id) || 0) + 1);

  const districts = drows.map((d) => {
    const did = Number(d.id);
    const dWhole = wholeDistrictIds.has(did);
    const tehsils = tehsilRows
      .filter((t) => Number(t.district_id) === did)
      .filter((t) => dWhole || partTehsilIds.has(Number(t.id)))
      .map((t) => {
        const tid = Number(t.id);
        const tWhole = dWhole || wholeTehsilIds.has(tid);
        return {
          id: tid,
          name: t.name,
          whole: tWhole,
          villages_all: tWhole,
          village_count: tWhole ? fullCounts.get(tid) || 0 : grantedVillages.get(tid) || 0,
        };
      })
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return { id: did, name: d.name, state_id: num(d.state_id), state_name: d.state_name || "", whole: dWhole, tehsils };
  });
  return { districts };
};

// the authorised villages of ONE tehsil inside one source (paged, searchable)
const listVillages = async (sourceGrants, tehsilId, { search = "", limit = 100, offset = 0 } = {}, runner = db) => {
  const [[t]] = await runner.query(
    `SELECT t.id, t.tehsil_name, t.district_id, d.state_id
       FROM geo_tehsils t JOIN geo_districts d ON d.id = t.district_id WHERE t.id = ?`,
    [tehsilId],
  );
  if (!t) throw new AuthError(404, "Tehsil not found");
  const tehsil = { level: "tehsil", tehsil_id: Number(t.id), district_id: Number(t.district_id), state_id: num(t.state_id) };
  const whole = sourceGrants.some((g) => covers(g, tehsil));
  const villageIds = sourceGrants.filter((g) => g.level === "village" && g.tehsil_id === tehsil.tehsil_id).map((g) => g.village_id);
  if (!whole && !villageIds.length) throw new AuthError(400, "This tehsil is not in the selected area source", { code: "AREA_NOT_AUTHORISED" });

  const where = ["v.tehsil_id = ?"];
  const params = [tehsilId];
  if (!whole) {
    where.push("v.id IN (?)");
    params.push(villageIds);
  }
  if (search) {
    where.push("v.village_name LIKE ?");
    params.push(`%${search}%`);
  }
  const [rows] = await runner.query(
    `SELECT v.id, v.village_name AS name FROM geo_villages v WHERE ${where.join(" AND ")}
      ORDER BY v.village_name LIMIT ? OFFSET ?`,
    [...params, Number(limit), Number(offset)],
  );
  const [[c]] = await runner.query(`SELECT COUNT(*) AS n FROM geo_villages v WHERE ${where.join(" AND ")}`, params);
  return {
    tehsil: { id: Number(t.id), name: t.tehsil_name, district_id: Number(t.district_id) },
    villages_all: whole,
    total: Number(c.n) || 0,
    items: rows.map((r) => ({ id: Number(r.id), name: r.name })),
  };
};

// ------------------------------------------------------------------ geo lookup of selections
// [{ level, district_id, tehsil_id, village_id }] -> same with every parent id + names (from the
// geo master only). Throws 400 on unknown ids or a child outside its given parent.
const resolveGeo = async (items, runner = db) => {
  const vIds = [...new Set(items.filter((a) => a.level === "village").map((a) => a.village_id))];
  const tIds = new Set(items.filter((a) => a.level === "tehsil").map((a) => a.tehsil_id));
  const dIds = new Set(items.filter((a) => a.level === "district").map((a) => a.district_id));
  const vById = new Map();
  if (vIds.length) {
    const [vs] = await runner.query("SELECT id, village_name, tehsil_id FROM geo_villages WHERE id IN (?)", [vIds]);
    for (const v of vs) {
      vById.set(Number(v.id), v);
      tIds.add(Number(v.tehsil_id));
    }
  }
  const tById = new Map();
  if (tIds.size) {
    const [ts] = await runner.query("SELECT id, tehsil_name, district_id FROM geo_tehsils WHERE id IN (?)", [[...tIds]]);
    for (const t of ts) {
      tById.set(Number(t.id), t);
      dIds.add(Number(t.district_id));
    }
  }
  const dById = new Map();
  if (dIds.size) {
    const [ds] = await runner.query(
      "SELECT id, district_name_english AS district_name, state_id FROM geo_districts WHERE id IN (?)",
      [[...dIds]],
    );
    for (const d of ds) dById.set(Number(d.id), d);
  }
  return items.map((a) => {
    const out = { ...a };
    if (a.level === "village") {
      const v = vById.get(a.village_id);
      if (!v) throw new AuthError(400, `Village ${a.village_id} not found`);
      if (a.tehsil_id && Number(v.tehsil_id) !== a.tehsil_id) throw new AuthError(400, `Village "${v.village_name}" is not in the selected tehsil`);
      out.village_name = v.village_name;
      out.tehsil_id = Number(v.tehsil_id);
    }
    if (a.level === "village" || a.level === "tehsil") {
      const t = tById.get(out.tehsil_id);
      if (!t) throw new AuthError(400, `Tehsil ${out.tehsil_id} not found`);
      if (a.district_id && Number(t.district_id) !== a.district_id) throw new AuthError(400, `Tehsil "${t.tehsil_name}" is not in the selected district`);
      out.tehsil_name = t.tehsil_name;
      out.district_id = Number(t.district_id);
    }
    const d = dById.get(out.district_id);
    if (!d) throw new AuthError(400, `District ${out.district_id} not found`);
    out.district_name = d.district_name;
    out.state_id = num(d.state_id);
    if (a.level === "district") {
      out.tehsil_id = null;
      out.village_id = null;
    }
    if (a.level === "tehsil") out.village_id = null;
    return out;
  });
};

// ------------------------------------------------------------------ beat selection -> beat rows
// selection: [{ territory_id|null, level: 'district'|'tehsil'|'village', district_id, tehsil_id, village_id }]
// Returns { rows: [{ level, state_id, district_id, tehsil_id, village_id, territory_id, ...names }], folded: [labels] }
//   * an area the source holds (it, or a parent of it) is kept as asked;
//   * a parent the source holds only in part becomes the held children ("Jaipur" on a village
//     territory = those villages) - a selection never grants more than the employee holds;
//   * anything else -> 400 AREA_NOT_AUTHORISED; an unknown / not-held territory -> 409 TERRITORY_NOT_HELD;
//   * duplicates and areas inside another selected area are folded into the larger one.
const normaliseBeatAreas = async (grants, selection, runner = db) => {
  const resolved = await resolveGeo(selection, runner);
  const rows = [];
  for (const a of resolved) {
    let tid = a.territory_id || null;
    // old request form (no level / source): the source is the grant that holds the area
    // (unnamed first, else a named territory); nothing is widened by this
    if (!tid && a.auto_source && !grantsOfSource(grants, null).some((g) => covers(g, a))) {
      const g = grants.find((x) => x.territory_id && covers(x, a));
      if (g) tid = g.territory_id;
    }
    const src = grantsOfSource(grants, tid);
    if (tid && !src.length) {
      throw new AuthError(409, "This territory is not assigned to the employee (any more)", {
        code: "TERRITORY_NOT_HELD",
        territory_id: tid,
      });
    }
    if (!tid && !src.length) {
      throw new AuthError(400, "The employee has no unnamed assigned areas", { code: "AREA_NOT_AUTHORISED", area: labelOf(a) });
    }
    if (src.some((g) => covers(g, a))) {
      const { auto_source: _drop, ...clean } = a;
      rows.push({ ...clean, territory_id: tid });
      continue;
    }
    const inside = src.filter((g) => covers(a, g));
    if (!inside.length) {
      throw new AuthError(400, `${labelOf(a)} is not in the employee's ${tid ? "territory" : "assigned areas"}`, {
        code: "AREA_NOT_AUTHORISED",
        area: labelOf(a),
        territory_id: tid,
      });
    }
    for (const g of inside) {
      rows.push({
        level: g.level,
        state_id: g.state_id,
        district_id: g.district_id,
        district_name: g.district_name,
        tehsil_id: g.level === "district" ? null : g.tehsil_id,
        tehsil_name: g.level === "district" ? null : g.tehsil_name,
        village_id: g.level === "village" ? g.village_id : null,
        village_name: g.level === "village" ? g.village_name : null,
        territory_id: tid,
      });
    }
  }

  // fold: larger first, drop anything an earlier kept row covers
  const ordered = rows.map((r, i) => ({ r, i })).sort((x, y) => RANK[x.r.level] - RANK[y.r.level] || x.i - y.i);
  const kept = [];
  const folded = [];
  for (const { r } of ordered) {
    const by = kept.find((k) => covers(k, r));
    if (by) {
      if (keyOf(by) !== keyOf(r)) folded.push(`${labelOf(r)} is inside ${labelOf(by)}`);
      continue;
    }
    kept.push(r);
  }
  // keep the order the user picked them in
  const order = new Map(rows.map((r, i) => [keyOf(r), i]));
  kept.sort((x, y) => order.get(keyOf(x)) - order.get(keyOf(y)));
  return { rows: kept, folded };
};

// is a saved STANDARD beat row still authorised for the employee (same source still holds it)?
const isRowStillAuthorised = (grants, row) => grantsOfSource(grants, num(row.territory_id)).some((g) => covers(g, row));

// does ANY current grant of the employee cover the area (for legacy "outside assigned areas" flags)?
const isCoveredByAny = (grants, area) => grants.some((g) => covers(g, area));

// beat rows + the assigned employee's grants -> each row with `status`
//   STANDARD: OK | NO_LONGER_ASSIGNED (its source does not hold it any more)
//   LEGACY  : OK | OUTSIDE_ASSIGNED   (no current grant of the employee covers the tehsil)
const annotateBeatRows = (grants, rows) =>
  rows.map((r) => {
    const area = { ...r, level: r.level || levelOfRow(r), state_id: r.state_id };
    let status = "OK";
    if (r.rule === "STANDARD") status = isRowStillAuthorised(grants, area) ? "OK" : "NO_LONGER_ASSIGNED";
    else status = isCoveredByAny(grants, area) ? "OK" : "OUTSIDE_ASSIGNED";
    return { ...r, status };
  });

// the STANDARD rows that may still authorise ledger-based visits
const effectiveStandardRows = (grants, rows) =>
  rows.filter((r) => r.rule === "STANDARD").filter((r) => isRowStillAuthorised(grants, { ...r, level: r.level || levelOfRow(r) }));

// the grant (named first) that covers an area - used when a legacy tehsil is kept at conversion
const coveringGrant = (grants, area) => {
  const list = grants.filter((g) => covers(g, area));
  return list.find((g) => g.territory_id) || list[0] || null;
};

module.exports = {
  AuthError,
  LEVELS,
  RANK,
  levelOfRow,
  covers,
  overlaps,
  keyOf,
  labelOf,
  getGrants,
  grantsOfSource,
  listSources,
  buildTree,
  listVillages,
  resolveGeo,
  normaliseBeatAreas,
  isRowStillAuthorised,
  isCoveredByAny,
  coveringGrant,
  annotateBeatRows,
  effectiveStandardRows,
};

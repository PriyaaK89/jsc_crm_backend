// models/business-plan/bpPlanArea.model.js — NEW (Package W, Dec 2026)
// A business plan of an employee who has assigned areas (Assign Area: named territories and
// unnamed areas) is made for ONE of those areas instead of a State + Business Plan territory.
// The plan's state is taken from the area. Columns business_plans.area_* (SQL BPA1).
// Before BPA1 (or before Package U's SQL U1) nothing changes: plans use State + Territory as today.
const db = require("../../config/db");
const auth = require("../beatAuthorization.model");
const areaModel = require("../beatArea.model");

const AREA_COLUMNS = [
  "area_key", "area_territory_id", "area_level", "area_state_id",
  "area_district_id", "area_tehsil_id", "area_village_id", "area_label",
];

// ------------------------------------------------------------------ schema probe
// found = remembered; missing = probed again after 60 s (same rule as beatArea.model.js)
let probeState = null;
const hasColumns = async () => {
  if (probeState && (probeState.ok || Date.now() - probeState.at < 60000)) return probeState.ok;
  let ok = false;
  try {
    await db.query(`SELECT ${AREA_COLUMNS.join(", ")} FROM business_plans LIMIT 0`);
    ok = true;
  } catch (e) {
    ok = false;
  }
  probeState = { ok, at: Date.now() };
  return ok;
};

// SQL BPA1 (plan columns) + SQL U1 (assigned areas with villages / named territories)
const installed = async () => (await hasColumns()) && (await areaModel.hasAreaV2());

// ------------------------------------------------------------------ options
const stateNames = new Map();
const stateOf = async (g) => {
  if (g.state_id) return Number(g.state_id);
  if (!g.district_id) return null;
  const [rows] = await db.query("SELECT state_id FROM geo_districts WHERE id = ?", [g.district_id]);
  return rows[0] && rows[0].state_id ? Number(rows[0].state_id) : null;
};
const stateNameOf = async (stateId, fallback = "") => {
  if (!stateId) return fallback;
  if (fallback) return fallback;
  if (stateNames.has(stateId)) return stateNames.get(stateId);
  const [rows] = await db.query("SELECT state_name FROM geo_states WHERE id = ?", [stateId]);
  const name = rows[0] ? rows[0].state_name || "" : "";
  stateNames.set(stateId, name);
  return name;
};

const idAtLevel = (g) => ({ state: g.state_id, district: g.district_id, tehsil: g.tehsil_id, village: g.village_id }[g.level]);

// the employee's areas as dropdown options:
//   a named territory = ONE option ("T:<territory id>"), shown by its name
//   every unnamed assigned area = one option ("A:<level>:<id>"), e.g. "Jaipur / Sanganer"
const optionsFor = async (employeeId) => {
  if (!employeeId) return [];
  const grants = await auth.getGrants(employeeId);
  const out = [];
  const named = new Map();
  for (const g of grants) {
    if (!g.territory_id) continue;
    if (!named.has(g.territory_id)) named.set(g.territory_id, []);
    named.get(g.territory_id).push(g);
  }
  for (const [territoryId, list] of named) {
    const first = list[0];
    const stateId = await stateOf(first);
    const levels = [...new Set(list.map((g) => g.level))];
    out.push({
      key: `T:${territoryId}`,
      kind: "TERRITORY",
      territory_id: territoryId,
      level: levels.length === 1 ? levels[0] : "mixed",
      state_id: stateId,
      state_name: await stateNameOf(stateId, first.state_name),
      district_id: null,
      tehsil_id: null,
      village_id: null,
      label: first.territory_name || `Territory ${territoryId}`,
      areas: list.map((g) => auth.labelOf(g)),
      area_count: list.length,
    });
  }
  for (const g of grants) {
    if (g.territory_id) continue;
    const stateId = await stateOf(g);
    out.push({
      key: `A:${g.level}:${idAtLevel(g)}`,
      kind: "AREA",
      territory_id: null,
      level: g.level,
      state_id: stateId,
      state_name: await stateNameOf(stateId, g.state_name),
      district_id: g.district_id || null,
      tehsil_id: g.tehsil_id || null,
      village_id: g.village_id || null,
      label: auth.labelOf(g),
      areas: [auth.labelOf(g)],
      area_count: 1,
    });
  }
  return out;
};

// ------------------------------------------------------------------ NEW (Dec 2026): several areas
// A plan may be made for SEVERAL of the employee's assigned areas (all of one state). The first one
// stays in business_plans.area_* (so every existing screen, approval and report works as before);
// the full list is in business_plan_areas (sql/EN3). Before EN3 only the first area is kept.
let listProbe = null;
const hasListTable = async () => {
  if (listProbe && (listProbe.ok || Date.now() - listProbe.at < 60000)) return listProbe.ok;
  let ok = false;
  try {
    await db.query("SELECT plan_id, area_key FROM business_plan_areas LIMIT 0");
    ok = true;
  } catch (e) {
    ok = false;
  }
  listProbe = { ok, at: Date.now() };
  return ok;
};

const saveList = async (runner, planId, list) => {
  if (!(await hasListTable())) return;
  await runner.query("DELETE FROM business_plan_areas WHERE plan_id = ?", [planId]);
  if (!list || !list.length) return;
  await runner.query(
    `INSERT INTO business_plan_areas (plan_id, position, area_key, area_label, area_state_id) VALUES ?`,
    [list.map((o, i) => [planId, i + 1, o.key, String(o.label || "").slice(0, 255), o.state_id || null])],
  );
};

// the business_plans.area_* values of an option (null = clear)
// CHANGED (Dec 2026): list = every chosen area (the first is `opt`); saved by saveColumns
const toColumns = (opt, list) => {
  const cols = toColumnsOne(opt);
  cols.__list = opt ? (list && list.length ? list : [opt]) : []; // not a column: saveColumns writes it to business_plan_areas
  return cols;
};
const toColumnsOne = (opt) =>
  opt
    ? {
      area_key: opt.key,
      area_territory_id: opt.territory_id || null,
      area_level: opt.level,
      area_state_id: opt.state_id || null,
      area_district_id: opt.district_id || null,
      area_tehsil_id: opt.tehsil_id || null,
      area_village_id: opt.village_id || null,
      area_label: String(opt.label || "").slice(0, 255),
    }
    : Object.fromEntries(AREA_COLUMNS.map((c) => [c, null]));

const saveColumns = async (runner, planId, cols) => {
  await runner.query(
    `UPDATE business_plans SET ${AREA_COLUMNS.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`,
    [...AREA_COLUMNS.map((c) => (cols[c] === undefined ? null : cols[c])), planId],
  );
  if (cols.__list !== undefined) await saveList(runner, planId, cols.__list); // NEW (Dec 2026)
};

// ------------------------------------------------------------------ read
const shape = (r) =>
  r && r.area_key
    ? {
      key: r.area_key,
      kind: String(r.area_key).startsWith("T:") ? "TERRITORY" : "AREA",
      territory_id: r.area_territory_id === null || r.area_territory_id === undefined ? null : Number(r.area_territory_id),
      level: r.area_level || null,
      state_id: r.area_state_id === null || r.area_state_id === undefined ? null : Number(r.area_state_id),
      district_id: r.area_district_id ? Number(r.area_district_id) : null,
      tehsil_id: r.area_tehsil_id ? Number(r.area_tehsil_id) : null,
      village_id: r.area_village_id ? Number(r.area_village_id) : null,
      label: r.area_label || "",
    }
    : null;

// adds area_key / assigned_area to each plan (no change before SQL BPA1)
const attach = async (items) => {
  const list = (items || []).filter(Boolean);
  if (!list.length || !(await hasColumns())) return items;
  const ids = list.map((p) => p.id);
  const [rows] = await db.query(`SELECT id, ${AREA_COLUMNS.join(", ")} FROM business_plans WHERE id IN (?)`, [ids]);
  const map = new Map(rows.map((r) => [Number(r.id), shape(r)]));
  // NEW (Dec 2026): every area of the plan (business_plan_areas); a plan saved with one area
  // (or before EN3) has just its area
  const many = new Map();
  if (await hasListTable()) {
    const [lrows] = await db.query(
      `SELECT plan_id, area_key, area_label, area_state_id FROM business_plan_areas
        WHERE plan_id IN (?) ORDER BY plan_id, position, id`,
      [ids],
    );
    for (const r of lrows) {
      const pid = Number(r.plan_id);
      if (!many.has(pid)) many.set(pid, []);
      many.get(pid).push({
        key: r.area_key,
        kind: String(r.area_key).startsWith("T:") ? "TERRITORY" : "AREA",
        label: r.area_label || "",
        state_id: r.area_state_id === null || r.area_state_id === undefined ? null : Number(r.area_state_id),
      });
    }
  }
  for (const p of list) {
    const a = map.get(Number(p.id)) || null;
    p.assigned_area = a;
    p.area_key = a ? a.key : null;
    const all = a ? (many.get(Number(p.id)) || [a]) : [];
    p.assigned_areas = all; // NEW (Dec 2026)
    p.area_keys = all.map((x) => x.key);
    p.area_labels = all.map((x) => x.label).join(", ");
  }
  return items;
};

module.exports = { AREA_COLUMNS, hasColumns, installed, optionsFor, toColumns, saveColumns, attach, hasListTable, saveList, _resetListProbe: () => { listProbe = null; } };

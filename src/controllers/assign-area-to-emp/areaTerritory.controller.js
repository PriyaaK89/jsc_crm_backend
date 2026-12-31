// controllers/assign-area-to-emp/areaTerritory.controller.js — NEW (Package T, 22 Dec 2026)
// Assign Area → Territories: a named territory with several areas (whole districts or single
// tehsils, districts of several states), assigned to one employee at a time (any designation),
// reassigned later without losing history.
//
// Permissions (routes): VIEW_AREA_ASSIGNMENT / UPDATE_AREA_ASSIGNMENT; Admin / Super Admin pass.
// Safety:
//   * every change runs in one transaction and locks the territory row (SELECT ... FOR UPDATE),
//     so two people changing / reassigning the same territory are serialised;
//   * area changes also take a database lock (GET_LOCK) for the overlap check between territories;
//   * the UNIQUE keys of SQL T1 refuse any duplicate that still collides (one active row per area,
//     one current holder, one active assigned-area row per territory area);
//   * history is never deleted (removed areas, ended holders and deactivated rows are kept, every
//     change is logged).
// The holder gets one employee_collection_areas row per territory area (territory_id set);
// hand-assigned areas (territory_id NULL) are never touched by a territory, and a manual
// Assign Area save never touches territory rows.
const db = require("../../config/db");
const model = require("../../models/assign-area-to-emp/areaTerritory.model");
// NEW (Package T, Assign Area integration): role rules + the employee's own rows
const areaModel = require("../../models/assign-area-to-emp/collectionArea.model");
const { _areaRules: RULES } = require("./collectionArea.controller");
// NEW (Package U): containment rules district > tehsil > village
const cov = require("../../models/beatAuthorization.model");

const MAX_AREAS = 500;

class AppError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const toId = (v, label) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new AppError(400, `Invalid ${label}`);
  return n;
};
const clean = (v, max) => String(v ?? "").trim().slice(0, max);
// CHANGED (Package U): + village level
const areaKey = (a) => `${a.district_id}-${a.tehsil_id || 0}-${a.village_id || 0}`;
const areaLabel = (a) => (a.village_id
  ? `${a.district_name} / ${a.tehsil_name} / ${a.village_name}`
  : a.tehsil_name ? `${a.district_name} / ${a.tehsil_name}` : `${a.district_name} (whole district)`);
const numOrNull = (v) => (v === null || v === undefined ? null : Number(v));
const plainArea = (a) => ({
  id: a.id === undefined ? undefined : Number(a.id),
  state_id: numOrNull(a.state_id),
  district_id: Number(a.district_id),
  tehsil_id: numOrNull(a.tehsil_id),
  village_id: numOrNull(a.village_id),
  state_name: a.state_name, district_name: a.district_name, tehsil_name: a.tehsil_name, village_name: a.village_name,
});

const fail = (res, error, what) => {
  if (error instanceof AppError) {
    return res.status(error.status).json({ success: false, message: error.message, ...error.extra });
  }
  if (error && error.status === 400) return res.status(400).json({ success: false, message: error.message });
  if (error && error.code === "ER_DUP_ENTRY") {
    const msg = /uq_area_territories_name|area_territories\.name/.test(error.message || "")
      ? "A territory with this name already exists"
      : "This change collides with a change made at the same time. Please refresh and try again.";
    return res.status(409).json({ success: false, message: msg });
  }
  console.error(`${what} error:`, error);
  return res.status(500).json({ success: false, message: `Failed to ${what}` });
};

// body.areas: [{ district_id, tehsil_id?, village_id? }]  (tehsil_id empty = the whole district;
// village_id = one village; CHANGED Package U)
const parseAreas = (value) => {
  if (!Array.isArray(value)) throw new AppError(400, "areas must be a list");
  if (value.length > MAX_AREAS) throw new AppError(400, `A territory can have at most ${MAX_AREAS} areas`);
  const seen = new Map();
  for (const a of value) {
    const district_id = toId(a && a.district_id, "district_id");
    const tRaw = a && a.tehsil_id;
    const tehsil_id = tRaw === undefined || tRaw === null || tRaw === "" ? null : toId(tRaw, "tehsil_id");
    const vRaw = a && a.village_id;
    const village_id = vRaw === undefined || vRaw === null || vRaw === "" ? null : toId(vRaw, "village_id");
    if (village_id && !tehsil_id) throw new AppError(400, "A village needs its tehsil_id");
    seen.set(`${district_id}-${tehsil_id || 0}-${village_id || 0}`, { district_id, tehsil_id, village_id });
  }
  const list = [...seen.values()];
  // NEW (Package U): a tehsil already holds all its villages
  const wholeT = new Set(list.filter((a) => a.tehsil_id && !a.village_id).map((a) => a.tehsil_id));
  if (list.some((a) => a.village_id && wholeT.has(a.tehsil_id))) {
    throw new AppError(400, "A whole tehsil is selected together with one of its villages. Keep either the tehsil or its villages.");
  }
  // a whole district already holds all its tehsils
  const whole = new Set(list.filter((a) => !a.tehsil_id).map((a) => a.district_id));
  const clash = list.find((a) => a.tehsil_id && whole.has(a.district_id));
  if (clash) {
    throw new AppError(400, "A whole district is selected together with one of its tehsils. Keep either the whole district or its tehsils.");
  }
  return list;
};

const refuseDuplicateName = async (conn, name, exceptId = 0) => {
  const [rows] = await conn.query("SELECT id FROM area_territories WHERE name = ? AND id <> ? LIMIT 1", [name, exceptId]);
  if (rows.length) throw new AppError(409, "A territory with this name already exists");
};

// CHANGED (Package U): overlaps are checked against ONE employee (the holder / the new holder):
// the same area may belong to territories of different employees, but one employee may not hold
// an area twice at any level - in two territories, or in a territory and his unnamed areas.
// No employee (an unassigned territory) -> nothing to check. `ignore(conflict)` -> skip a conflict
// (the unnamed rows that a new territory takes over).
const refuseOverlaps = async (conn, territoryId, areas, employeeId = null, ignore = null) => {
  if (!employeeId) return;
  let overlaps = await model.findEmployeeConflicts(conn, employeeId, areas, territoryId || 0);
  if (ignore) overlaps = overlaps.filter((o) => !ignore(o));
  if (overlaps.length) {
    const first = overlaps[0];
    const where = first.territory_name ? `the territory "${first.territory_name}"` : "the unnamed assigned areas";
    throw new AppError(
      409,
      `${first.with} overlaps ${first.area}, which this employee already holds in ${where}${overlaps.length > 1 ? ` (and ${overlaps.length - 1} more overlap)` : ""}`,
      { code: "OVERLAP_SAME_EMPLOYEE", overlaps },
    );
  }
};

// NEW (Package U): one territory may not hold an area twice (a district and its tehsil, a tehsil
// and its village)
const refuseSelfOverlap = (areas) => {
  const list = areas.map((a) => ({ ...a, level: cov.levelOfRow(a) }));
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      if (cov.overlaps(list[i], list[j])) {
        throw new AppError(400, `${cov.labelOf(list[i])} and ${cov.labelOf(list[j])} overlap. Keep the larger area or its parts, not both.`, {
          code: "OVERLAP_IN_TERRITORY",
        });
      }
    }
  }
};

// territory detail (areas, holder, full history)
const detailOf = async (conn, id) => {
  const t = await model.getTerritory(conn, id);
  if (!t) return null;
  const areas = await model.getCurrentAreas(conn, id);
  const all = await model.getAllAreas(conn, id);
  return {
    id: t.id,
    name: t.name,
    description: t.description,
    is_active: Number(t.is_active) === 1,
    created_by_name: t.created_by_name,
    created_at: t.created_at,
    updated_by_name: t.updated_by_name,
    updated_at: t.updated_at,
    areas: areas.map((a) => ({ ...a, label: areaLabel(a) })),
    level: levelOfAreas(areas), // NEW (Package T); CHANGED (Package U): + village
    state_names: [...new Set(areas.map((a) => a.state_name))],
    holder: await model.getCurrentHolder(conn, id),
    history: {
      areas: all.map((a) => ({ ...a, label: areaLabel(a), is_current: !a.removed_at })),
      assignments: await model.getAssignmentHistory(conn, id),
      log: await model.getLog(conn, id),
    },
  };
};

// "district" = whole districts only, "tehsil" = tehsils only, "mixed" = both (made through the API)
const levelOf = (areaCount, tehsilCount, villageCount = 0) => {
  if (!areaCount) return null;
  if (villageCount === areaCount) return "village"; // NEW (Package U)
  if (villageCount) return "mixed";
  return tehsilCount === 0 ? "district" : tehsilCount === areaCount ? "tehsil" : "mixed";
};
const levelOfAreas = (areas) => levelOf(
  areas.length,
  areas.filter((a) => a.tehsil_id !== null && a.tehsil_id !== undefined && !a.village_id).length,
  areas.filter((a) => a.village_id).length,
);

// run fn(conn) in one transaction; withAreaLock -> also the overlap lock
const inTx = async (fn, { withAreaLock = false } = {}) => {
  const conn = await db.getConnection();
  let locked = false;
  try {
    if (withAreaLock) {
      locked = await model.getAreaLock(conn);
      if (!locked) throw new AppError(409, "Territory areas are being changed by someone else. Please try again.");
    }
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) {
    try { await conn.rollback(); } catch (x) { /* ignore */ }
    throw e;
  } finally {
    if (locked) await model.releaseAreaLock(conn);
    conn.release();
  }
};

// ================================================================== READ
// GET /area-territories?status=active|inactive|all&search=
exports.listTerritories = async (req, res) => {
  try {
    const status = ["active", "inactive", "all"].includes(req.query.status) ? req.query.status : "active";
    const rows = await model.listTerritories({ status, search: clean(req.query.search, 100) });
    // NEW (31 Dec 2026, Package 9): district names of each territory (list "Areas" column)
    let districtsOf = new Map();
    try {
      districtsOf = await model.listTerritoryDistricts(rows.map((r) => r.id));
    } catch (e) {
      console.error("territory districts:", e.message); // the list still answers as before
    }
    const data = rows.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      is_active: Number(r.is_active) === 1,
      area_count: Number(r.area_count) || 0,
      state_count: Number(r.state_count) || 0,
      districts: districtsOf.get(Number(r.id)) || [], // NEW (31 Dec 2026, Package 9)
      // NEW: what the areas are (Assign Area edits a territory at this level)
      level: levelOf(Number(r.area_count) || 0, Number(r.tehsil_area_count) || 0, Number(r.village_area_count) || 0),
      holder: r.employee_id
        ? { employee_id: r.employee_id, name: r.employee_name, job_role: r.employee_job_role, assigned_at: r.assigned_at }
        : null,
      created_by_name: r.created_by_name,
      created_at: r.created_at,
      updated_at: r.updated_at,
    }));
    res.status(200).json({ success: true, data });
  } catch (error) {
    fail(res, error, "fetch territories");
  }
};

// GET /area-territories/:id
exports.getTerritory = async (req, res) => {
  try {
    const id = toId(req.params.id, "territory id");
    const data = await detailOf(db, id);
    if (!data) return res.status(404).json({ success: false, message: "Territory not found" });
    res.status(200).json({ success: true, data });
  } catch (error) {
    fail(res, error, "fetch territory");
  }
};

// GET /area-territory-employees?search=   active employees of any designation
exports.listAssignableEmployees = async (req, res) => {
  try {
    const data = await model.listAssignableEmployees(clean(req.query.search, 100));
    res.status(200).json({ success: true, data });
  } catch (error) {
    fail(res, error, "fetch employees");
  }
};

// ================================================================== CREATE
// POST /area-territories   body: { name, description?, areas: [...], employee_id? }
exports.createTerritory = async (req, res) => {
  try {
    const me = req.user.id;
    const name = clean(req.body.name, 150);
    if (name.length < 2) throw new AppError(400, "Territory name is required");
    const description = clean(req.body.description, 500);
    const wanted = parseAreas(req.body.areas || []);
    if (!wanted.length) throw new AppError(400, "Select at least one area");
    const employeeId = req.body.employee_id ? toId(req.body.employee_id, "employee_id") : null;

    const id = await inTx(async (conn) => {
      await refuseDuplicateName(conn, name);
      const areas = await model.resolveAreaInput(conn, wanted);
      refuseSelfOverlap(areas);
      let employee = null;
      if (employeeId) {
        employee = await model.getActiveUser(conn, employeeId);
        if (!employee) throw new AppError(400, "The selected employee is not active");
      }
      await refuseOverlaps(conn, 0, areas, employee ? employee.id : null);
      const tid = await model.insertTerritory(conn, { name, description, userId: me });
      await model.lockTerritory(conn, tid);
      const rows = await model.addAreas(conn, tid, areas, me);
      await model.addLog(conn, tid, "CREATED", me, { name, areas: rows.map(areaLabel) });
      if (employee) {
        await model.startAssignment(conn, tid, employee.id, me);
        const n = await model.insertHolderRows(conn, tid, employee.id, rows, me);
        await model.addLog(conn, tid, "ASSIGNED", me, { employee_id: employee.id, employee_name: employee.name, area_rows: n });
      }
      return tid;
    }, { withAreaLock: true });

    res.status(201).json({ success: true, message: "Territory created", data: await detailOf(db, id) });
  } catch (error) {
    fail(res, error, "create territory");
  }
};

// the territory's area list becomes `wanted`: missing areas removed (kept as history), new ones
// added; the holder's assigned-area rows follow. Caller holds the territory lock + area lock.
// (CHANGED, Package T integration: moved out of updateTerritory unchanged, also used below)
const applyAreaChanges = async (conn, id, t, wanted, me) => {
  const out = { added: [], removed: [] };
  const current = await model.getCurrentAreas(conn, id);
  const currentByKey = new Map(current.map((a) => [areaKey(plainArea(a)), a]));
  const wantedKeys = new Set(wanted.map(areaKey));
  const toAdd = wanted.filter((a) => !currentByKey.has(areaKey(a)));
  const toRemove = current.filter((a) => !wantedKeys.has(areaKey(plainArea(a))));

  const holder = await model.getCurrentHolder(conn, id, true);
  // CHANGED (Package U): checked against the holder's other areas (not other employees')
  if (toAdd.length && Number(t.is_active) === 1) {
    const resolved = await model.resolveAreaInput(conn, toAdd);
    refuseSelfOverlap([...resolved, ...current.filter((a) => wantedKeys.has(areaKey(plainArea(a)))).map(plainArea)]);
    await refuseOverlaps(conn, id, resolved, holder ? Number(holder.employee_id) : null);
  }

  // remove first (keeps the history rows, frees the unique keys), then add
  if (toRemove.length) {
    const ids = toRemove.map((a) => Number(a.id));
    await model.deactivateHolderRowsForAreas(conn, ids);
    await model.removeAreas(conn, ids, me);
    await model.addLog(conn, id, "AREAS_REMOVED", me, { areas: toRemove.map(areaLabel), holder_id: holder ? holder.employee_id : null });
    out.removed = toRemove.map(areaLabel);
  }
  if (toAdd.length) {
    const resolved = await model.resolveAreaInput(conn, toAdd);
    const rows = await model.addAreas(conn, id, resolved, me);
    if (holder) await model.insertHolderRows(conn, id, holder.employee_id, rows, me);
    await model.addLog(conn, id, "AREAS_ADDED", me, { areas: rows.map(areaLabel), holder_id: holder ? holder.employee_id : null });
    out.added = rows.map(areaLabel);
  }
  return out;
};

// ================================================================== ASSIGN AREA PAGE
// POST /area-territories/save-selection   (UPDATE_AREA_ASSIGNMENT)
// The areas picked on Assign Area (ids of the picker's level), saved as a named territory.
//   New:  body { employee_id, name, area_ids, role? }
//         level = the employee's role level (ROLE_AREA_CONFIG): district or tehsil only.
//         The territory is created and assigned to the employee; his own (manual) rows for
//         exactly these areas are ended (kept as history) - the territory rows replace them.
//         His other manual areas are not touched.
//   Edit: body { territory_id, name, area_ids }
//         level = the territory's own level; the name and the area list are replaced (removed
//         areas kept as history); the current holder's rows follow. Manual rows are not touched.
exports.saveSelection = async (req, res) => {
  try {
    const me = req.user.id;
    const body = req.body || {};
    const name = clean(body.name, 150);
    if (name.length < 2) throw new AppError(400, "Enter the territory name (at least 2 characters)");
    if (!Array.isArray(body.area_ids)) throw new AppError(400, "area_ids must be a list");
    const ids = [...new Set(body.area_ids.map((v) => toId(v, "area id")))];
    if (!ids.length) throw new AppError(400, "Select at least one area for the territory");
    if (ids.length > MAX_AREAS) throw new AppError(400, `A territory can have at most ${MAX_AREAS} areas`);
    const territoryId = body.territory_id ? toId(body.territory_id, "territory_id") : null;
    const employeeId = territoryId ? null : toId(body.employee_id, "employee_id");

    const result = await inTx(async (conn) => {
      let unit;
      let employee = null;
      let t = null;

      if (territoryId) {
        t = await model.lockTerritory(conn, territoryId);
        if (!t) throw new AppError(404, "Territory not found");
        if (Number(t.is_active) !== 1) throw new AppError(409, "This territory is inactive. Activate it before editing.");
        const current = await model.getCurrentAreas(conn, territoryId);
        unit = levelOfAreas(current);
        if (unit === "mixed") {
          throw new AppError(409, "This territory has areas of different levels (districts, tehsils, villages) together, so it cannot be edited at one level here.");
        }
        if (!unit) unit = "district";
      } else {
        employee = await areaModel.getEmployee(conn, employeeId, true);
        if (!employee) throw new AppError(404, "Employee not found");
        const active = await model.getActiveUser(conn, employeeId);
        if (!active) throw new AppError(400, "The selected employee is not active");
        const role = RULES.roleOfEmployee(employee);
        if (!role) throw new AppError(400, `"${employee.job_role_name}" is not a collection-area role`);
        if (body.role && RULES.normalizeRole(body.role) !== role) {
          throw new AppError(400, `Selected role does not match the employee's role (${role})`);
        }
        const cfg = RULES.ROLE_AREA_CONFIG[role];
        unit = cfg.unit;
        // CHANGED (Package U): villages too (FA); ZSM state areas stay unnamed
        if (!["district", "tehsil", "village"].includes(unit)) {
          throw new AppError(400, `A named territory is made of districts, tehsils or villages. ${role} areas are assigned by ${unit}, so save them without a territory name.`);
        }
      }

      // the ids are of `unit`; parents come from the geo master only
      const rows = await areaModel.resolveAreas(conn, unit, ids);
      const key = `${unit}_id`;
      const found = new Set(rows.map((r) => Number(r[key])));
      const missing = ids.filter((v) => !found.has(v));
      if (missing.length) throw new AppError(400, `Invalid ${unit} id(s): ${missing.join(", ")}`);

      if (employee) {
        // the same manager-coverage rule as a manual save (no override for territories)
        const { outside, message } = await RULES.findOutsideCoverage(conn, employee, RULES.ROLE_AREA_CONFIG[RULES.roleOfEmployee(employee)], rows);
        if (outside.size) {
          throw new AppError(422, message, { code: "OUTSIDE_MANAGER_COVERAGE", outside_area_ids: [...outside], can_override: false });
        }
      }

      const wanted = rows.map((r) => ({
        district_id: Number(r.district_id),
        tehsil_id: unit === "tehsil" || unit === "village" ? Number(r.tehsil_id) : null,
        village_id: unit === "village" ? Number(r.village_id) : null,
      }));

      if (t) {
        if (name !== t.name) {
          await refuseDuplicateName(conn, name, territoryId);
          await model.updateTerritory(conn, territoryId, { name, description: t.description, userId: me });
          await model.addLog(conn, territoryId, "UPDATED", me, { from: { name: t.name, description: t.description }, to: { name, description: t.description } });
        }
        const changed = await applyAreaChanges(conn, territoryId, t, wanted, me);
        return { id: territoryId, created: false, renamed: name !== t.name, ...changed };
      }

      await refuseDuplicateName(conn, name);
      const areas = await model.resolveAreaInput(conn, wanted);
      // CHANGED (Package U): his unnamed rows for exactly these areas are taken over (not a
      // conflict); any other overlap with his areas (other territories, parents / children) is
      const takenOver = new Set(areas.map((a) => cov.keyOf({ ...a, level: cov.levelOfRow(a) })));
      // (exact = the same area at the same level: exactly the unnamed rows that are moved below)
      if (!takenOver.size) throw new AppError(400, "Select at least one area for the territory");
      await refuseOverlaps(conn, 0, areas, employee.id, (o) => !o.territory_id && o.exact);
      const tid = await model.insertTerritory(conn, { name, description: "", userId: me });
      await model.lockTerritory(conn, tid);
      const added = await model.addAreas(conn, tid, areas, me);
      await model.addLog(conn, tid, "CREATED", me, { name, areas: added.map(areaLabel) }, "Created on Assign Area");
      const moved = await areaModel.deactivateManualAreasByUnit(conn, employee.id, unit, ids);
      await model.startAssignment(conn, tid, employee.id, me);
      const n = await model.insertHolderRows(conn, tid, employee.id, added, me);
      await model.addLog(conn, tid, "ASSIGNED", me, {
        employee_id: employee.id, employee_name: employee.name, area_rows: n, manual_rows_replaced: moved,
      });
      return { id: tid, created: true, manual_rows_replaced: moved };
    }, { withAreaLock: true });

    res.status(result.created ? 201 : 200).json({
      success: true,
      message: result.created ? `Territory "${name}" saved` : `Territory "${name}" updated`,
      changes: result,
      data: await detailOf(db, result.id),
    });
  } catch (error) {
    fail(res, error, "save territory");
  }
};

// ================================================================== EDIT
// PUT /area-territories/:id   body: { name?, description?, areas? (the full wanted list) }
// Areas not in the list are removed (kept as history), new ones added; the holder's
// assigned-area rows follow (removed -> deactivated, added -> created).
exports.updateTerritory = async (req, res) => {
  try {
    const me = req.user.id;
    const id = toId(req.params.id, "territory id");
    const hasAreas = req.body.areas !== undefined;
    const wanted = hasAreas ? parseAreas(req.body.areas) : null;
    if (hasAreas && !wanted.length) throw new AppError(400, "A territory needs at least one area");

    const summary = await inTx(async (conn) => {
      const t = await model.lockTerritory(conn, id);
      if (!t) throw new AppError(404, "Territory not found");
      const out = { renamed: false, added: [], removed: [] };

      const name = req.body.name !== undefined ? clean(req.body.name, 150) : t.name;
      const description = req.body.description !== undefined ? clean(req.body.description, 500) : t.description;
      if (name.length < 2) throw new AppError(400, "Territory name is required");
      if (name !== t.name) await refuseDuplicateName(conn, name, id);
      if (name !== t.name || (description || "") !== (t.description || "")) {
        await model.updateTerritory(conn, id, { name, description, userId: me });
        await model.addLog(conn, id, "UPDATED", me, { from: { name: t.name, description: t.description }, to: { name, description } });
        out.renamed = name !== t.name;
      }

      if (hasAreas) {
        const changed = await applyAreaChanges(conn, id, t, wanted, me);
        out.added = changed.added;
        out.removed = changed.removed;
      }
      return out;
    }, { withAreaLock: hasAreas });

    res.status(200).json({ success: true, message: "Territory updated", changes: summary, data: await detailOf(db, id) });
  } catch (error) {
    fail(res, error, "update territory");
  }
};

// ================================================================== ASSIGN / REASSIGN
// POST /area-territories/:id/assign   body: { employee_id, reason? }
// No holder -> assigned. Another holder -> reassigned: his territory rows are deactivated
// (kept as history), his assignment is ended with the reason, the new employee gets the rows.
exports.assignTerritory = async (req, res) => {
  try {
    const me = req.user.id;
    const id = toId(req.params.id, "territory id");
    const employeeId = toId(req.body.employee_id, "employee_id");
    const reason = clean(req.body.reason, 255);

    const result = await inTx(async (conn) => {
      const t = await model.lockTerritory(conn, id);
      if (!t) throw new AppError(404, "Territory not found");
      if (Number(t.is_active) !== 1) throw new AppError(400, "Activate the territory before assigning it");
      const employee = await model.getActiveUser(conn, employeeId);
      if (!employee) throw new AppError(400, "The selected employee is not active");

      const holder = await model.getCurrentHolder(conn, id, true);
      if (holder && Number(holder.employee_id) === employeeId) {
        throw new AppError(400, `${employee.name} already holds this territory`);
      }
      if (holder && reason.length < 3) throw new AppError(400, "Please give a reason for the reassignment");

      const areas = await model.getCurrentAreas(conn, id);
      // NEW (Package U): the new holder must not already hold any of these areas (at any level)
      await refuseOverlaps(conn, id, areas.map(plainArea), employeeId);
      if (holder) {
        const off = await model.deactivateHolderRows(conn, id);
        await model.endAssignment(conn, holder.id, me, reason);
        await model.addLog(conn, id, "UNASSIGNED", me, { employee_id: holder.employee_id, employee_name: holder.employee_name, area_rows_deactivated: off }, reason);
      }
      await model.startAssignment(conn, id, employeeId, me);
      const n = await model.insertHolderRows(conn, id, employeeId, areas.map((a) => ({
        id: Number(a.id), state_id: Number(a.state_id), district_id: Number(a.district_id), tehsil_id: a.tehsil_id === null ? null : Number(a.tehsil_id),
        village_id: numOrNull(a.village_id), // NEW (Package U)
      })), me);
      await model.addLog(conn, id, holder ? "REASSIGNED" : "ASSIGNED", me, {
        from_employee_id: holder ? holder.employee_id : null,
        from_employee_name: holder ? holder.employee_name : null,
        employee_id: employeeId,
        employee_name: employee.name,
        area_rows: n,
      }, reason || null);
      return { reassigned: !!holder, from: holder ? holder.employee_name : null, to: employee.name };
    });

    res.status(200).json({
      success: true,
      message: result.reassigned ? `Territory reassigned from ${result.from} to ${result.to}` : `Territory assigned to ${result.to}`,
      data: await detailOf(db, id),
    });
  } catch (error) {
    fail(res, error, "assign territory");
  }
};

// POST /area-territories/:id/unassign   body: { reason }
exports.unassignTerritory = async (req, res) => {
  try {
    const me = req.user.id;
    const id = toId(req.params.id, "territory id");
    const reason = clean(req.body.reason, 255);
    if (reason.length < 3) throw new AppError(400, "Please give a reason");

    await inTx(async (conn) => {
      const t = await model.lockTerritory(conn, id);
      if (!t) throw new AppError(404, "Territory not found");
      const holder = await model.getCurrentHolder(conn, id, true);
      if (!holder) throw new AppError(400, "This territory is not assigned to anybody");
      const off = await model.deactivateHolderRows(conn, id);
      await model.endAssignment(conn, holder.id, me, reason);
      await model.addLog(conn, id, "UNASSIGNED", me, { employee_id: holder.employee_id, employee_name: holder.employee_name, area_rows_deactivated: off }, reason);
    });

    res.status(200).json({ success: true, message: "Territory unassigned", data: await detailOf(db, id) });
  } catch (error) {
    fail(res, error, "unassign territory");
  }
};

// POST /area-territories/:id/status   body: { is_active: true|false, reason? }
// Deactivating also ends the current holder (rows deactivated, history kept).
// Activating checks that its areas do not overlap another active territory.
exports.setTerritoryStatus = async (req, res) => {
  try {
    const me = req.user.id;
    const id = toId(req.params.id, "territory id");
    const active = req.body.is_active === true || req.body.is_active === 1 || req.body.is_active === "1" || req.body.is_active === "true";
    const reason = clean(req.body.reason, 255);

    await inTx(async (conn) => {
      const t = await model.lockTerritory(conn, id);
      if (!t) throw new AppError(404, "Territory not found");
      if ((Number(t.is_active) === 1) === active) {
        throw new AppError(400, active ? "The territory is already active" : "The territory is already inactive");
      }
      if (active) {
        // CHANGED (Package U): overlaps are per holder; a deactivated territory has no holder, so
        // the check happens when it is assigned again
        await model.setActive(conn, id, true, me);
        await model.addLog(conn, id, "ACTIVATED", me, null, reason || null);
      } else {
        const holder = await model.getCurrentHolder(conn, id, true);
        if (holder) {
          const off = await model.deactivateHolderRows(conn, id);
          await model.endAssignment(conn, holder.id, me, reason || "Territory deactivated");
          await model.addLog(conn, id, "UNASSIGNED", me, { employee_id: holder.employee_id, employee_name: holder.employee_name, area_rows_deactivated: off }, reason || "Territory deactivated");
        }
        await model.setActive(conn, id, false, me);
        await model.addLog(conn, id, "DEACTIVATED", me, null, reason || null);
      }
    }, { withAreaLock: active });

    res.status(200).json({ success: true, message: active ? "Territory activated" : "Territory deactivated", data: await detailOf(db, id) });
  } catch (error) {
    fail(res, error, "change territory status");
  }
};

// GET /employee-territories/:employeeId   territories an employee holds now
exports.getEmployeeTerritories = async (req, res) => {
  try {
    const employeeId = toId(req.params.employeeId, "employeeId");
    res.status(200).json({ success: true, data: await model.getTerritoriesOfEmployee(employeeId) });
  } catch (error) {
    fail(res, error, "fetch employee territories");
  }
};

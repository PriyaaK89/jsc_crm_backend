// models/assign-area-to-emp/areaTerritory.model.js — NEW (Package T, 22 Dec 2026)
// Assign Area territories (SQL T1): area_territories, area_territory_areas,
// area_territory_assignments, area_territory_log, and the rows they add to
// employee_collection_areas (territory_id / territory_area_id).
// Business Plan territories (bp_*) are a separate module and are never read or changed here.
//
// History is never deleted: a removed area keeps its row (removed_at), an ended holder keeps
// its row (ended_at), assigned-area rows are deactivated (is_active = 0), every change is logged.
// Every write function takes the transaction connection `conn`.
const db = require("../../config/db");
// NEW (Package U): containment rules (district > tehsil > village) shared with the beat code
const cov = require("../beatAuthorization.model");

const num = (v) => (v === null || v === undefined ? null : Number(v));

// ------------------------------------------------------------------ locks / reads
const lockTerritory = async (conn, id) => {
  const [rows] = await conn.query("SELECT * FROM area_territories WHERE id = ? FOR UPDATE", [id]);
  return rows[0] || null;
};

// one database-wide lock for "which areas belong to which territory" (overlap check);
// released by releaseAreaLock or when the connection ends
const AREA_LOCK = "area_territory_areas";
const getAreaLock = async (conn) => {
  const [[r]] = await conn.query("SELECT GET_LOCK(?, 10) AS got", [AREA_LOCK]);
  return Number(r && r.got) === 1;
};
const releaseAreaLock = async (conn) => {
  try { await conn.query("SELECT RELEASE_LOCK(?) AS r", [AREA_LOCK]); } catch (e) { /* connection ends anyway */ }
};

const getActiveUser = async (conn, userId) => {
  const [rows] = await conn.query(
    `SELECT u.id, u.name, u.is_active, jr.name AS job_role
       FROM users u LEFT JOIN job_roles jr ON jr.id = u.job_role_id
      WHERE u.id = ?`,
    [userId],
  );
  const u = rows[0];
  return u && Number(u.is_active) === 1 ? u : null;
};

// [{ district_id, tehsil_id|null, village_id|null }] -> rows with state_id + names from the geo master.
// Throws { status: 400 } on unknown ids or a tehsil / village outside its parent.
// CHANGED (Package U): village level (village_id; its tehsil and district come from the master)
const resolveAreaInput = async (conn, list) => {
  const villageIds = [...new Set(list.filter((a) => a.village_id).map((a) => a.village_id))];
  const [vs] = villageIds.length
    ? await conn.query("SELECT id, tehsil_id, village_name FROM geo_villages WHERE id IN (?)", [villageIds])
    : [[]];
  const vById = new Map(vs.map((v) => [Number(v.id), v]));
  list = list.map((a) => {
    if (!a.village_id) return a;
    const v = vById.get(a.village_id);
    if (!v) throw Object.assign(new Error(`Village ${a.village_id} not found`), { status: 400 });
    if (a.tehsil_id && Number(v.tehsil_id) !== a.tehsil_id) {
      throw Object.assign(new Error(`Village "${v.village_name}" is not in the selected tehsil`), { status: 400 });
    }
    return { ...a, tehsil_id: Number(v.tehsil_id) };
  });
  const tehsilIdsAll = [...new Set(list.filter((a) => a.tehsil_id).map((a) => a.tehsil_id))];
  if (tehsilIdsAll.length) {
    // the district of a village / tehsil comes from the master when it was not sent
    const [tsd] = await conn.query("SELECT id, district_id FROM geo_tehsils WHERE id IN (?)", [tehsilIdsAll]);
    const tdist = new Map(tsd.map((t) => [Number(t.id), Number(t.district_id)]));
    list = list.map((a) => (a.tehsil_id && !a.district_id ? { ...a, district_id: tdist.get(a.tehsil_id) || 0 } : a));
  }
  const districtIds = [...new Set(list.map((a) => a.district_id))];
  const tehsilIds = [...new Set(list.filter((a) => a.tehsil_id).map((a) => a.tehsil_id))];
  const [ds] = districtIds.length
    ? await conn.query(
      `SELECT d.id, d.state_id, d.district_name_english AS district_name, s.state_name
         FROM geo_districts d JOIN geo_states s ON s.id = d.state_id WHERE d.id IN (?)`,
      [districtIds],
    )
    : [[]];
  const [ts] = tehsilIds.length
    ? await conn.query("SELECT id, district_id, tehsil_name FROM geo_tehsils WHERE id IN (?)", [tehsilIds])
    : [[]];
  const dById = new Map(ds.map((d) => [Number(d.id), d]));
  const tById = new Map(ts.map((t) => [Number(t.id), t]));
  return list.map((a) => {
    const d = dById.get(a.district_id);
    if (!d) throw Object.assign(new Error(`District ${a.district_id} not found`), { status: 400 });
    let tehsilName = null;
    if (a.tehsil_id) {
      const t = tById.get(a.tehsil_id);
      if (!t) throw Object.assign(new Error(`Tehsil ${a.tehsil_id} not found`), { status: 400 });
      if (Number(t.district_id) !== a.district_id) {
        throw Object.assign(new Error(`Tehsil "${t.tehsil_name}" is not in district "${d.district_name}"`), { status: 400 });
      }
      tehsilName = t.tehsil_name;
    }
    const v = a.village_id ? vById.get(a.village_id) : null;
    return {
      state_id: Number(d.state_id),
      state_name: d.state_name,
      district_id: a.district_id,
      district_name: d.district_name,
      tehsil_id: a.tehsil_id || null,
      tehsil_name: tehsilName,
      village_id: a.village_id || null, // NEW (Package U)
      village_name: v ? v.village_name : null,
    };
  });
};

const AREA_SELECT = `
  SELECT a.id, a.territory_id, a.state_id, s.state_name, a.district_id,
         d.district_name_english AS district_name, a.tehsil_id, t.tehsil_name,
         a.village_id, v.village_name,
         a.added_by, ab.name AS added_by_name, a.added_at, a.removed_by, rb.name AS removed_by_name, a.removed_at
    FROM area_territory_areas a
    LEFT JOIN geo_states s ON s.id = a.state_id
    LEFT JOIN geo_districts d ON d.id = a.district_id
    LEFT JOIN geo_tehsils t ON t.id = a.tehsil_id
    LEFT JOIN geo_villages v ON v.id = a.village_id
    LEFT JOIN users ab ON ab.id = a.added_by
    LEFT JOIN users rb ON rb.id = a.removed_by`;

const getCurrentAreas = async (conn, territoryId) => {
  const [rows] = await conn.query(
    `${AREA_SELECT} WHERE a.territory_id = ? AND a.removed_at IS NULL
     ORDER BY s.state_name, d.district_name_english, t.tehsil_name, v.village_name`,
    [territoryId],
  );
  return rows;
};

const getAllAreas = async (conn, territoryId) => {
  const [rows] = await conn.query(
    `${AREA_SELECT} WHERE a.territory_id = ? ORDER BY a.id`,
    [territoryId],
  );
  return rows;
};

// NEW (Package U): overlaps are checked PER EMPLOYEE. The same area may belong to territories of
// different employees; one employee may not hold an area twice at any level (district > tehsil >
// village): not in two of his territories, not in a territory and his unnamed rows.
// Returns the employee's active rows (other than territory `excludeTerritoryId`) that overlap.
const findEmployeeConflicts = async (conn, employeeId, areas, excludeTerritoryId = 0) => {
  if (!employeeId || !areas.length) return [];
  const [rows] = await conn.query(
    `SELECT e.id, e.state_id, e.district_id, e.tehsil_id, e.village_id, e.territory_id, tr.name AS territory_name,
            s.state_name, d.district_name_english AS district_name, t.tehsil_name, v.village_name
       FROM employee_collection_areas e
       LEFT JOIN area_territories tr ON tr.id = e.territory_id
       LEFT JOIN geo_states s ON s.id = e.state_id
       LEFT JOIN geo_districts d ON d.id = e.district_id
       LEFT JOIN geo_tehsils t ON t.id = e.tehsil_id
       LEFT JOIN geo_villages v ON v.id = e.village_id
      WHERE e.employee_id = ? AND e.is_active = 1 AND (e.territory_id IS NULL OR e.territory_id <> ?)`,
    [employeeId, excludeTerritoryId || 0],
  );
  const out = [];
  for (const want of areas) {
    for (const r of rows) {
      if (cov.overlaps(want, r)) {
        out.push({
          row_id: Number(r.id),
          territory_id: num(r.territory_id),
          territory_name: r.territory_name || null,
          area: cov.labelOf(r),
          with: cov.labelOf(want),
          exact: cov.keyOf(want) === cov.keyOf(r),
        });
      }
    }
  }
  return out;
};

// (Package T) active areas of OTHER active territories that overlap these. Not used for checks
// any more since Package U (the same area may be in territories of different employees).
const findOverlaps = async (conn, territoryId, areas) => {
  if (!areas.length) return [];
  const districtIds = [...new Set(areas.map((a) => a.district_id))];
  const [rows] = await conn.query(
    `SELECT a.district_id, a.tehsil_id, tr.id AS territory_id, tr.name AS territory_name,
            d.district_name_english AS district_name, t.tehsil_name
       FROM area_territory_areas a
       JOIN area_territories tr ON tr.id = a.territory_id AND tr.is_active = 1
       LEFT JOIN geo_districts d ON d.id = a.district_id
       LEFT JOIN geo_tehsils t ON t.id = a.tehsil_id
      WHERE a.removed_at IS NULL AND a.territory_id <> ? AND a.district_id IN (?)`,
    [territoryId || 0, districtIds],
  );
  const out = [];
  for (const want of areas) {
    for (const r of rows) {
      if (Number(r.district_id) !== want.district_id) continue;
      const theirs = num(r.tehsil_id);
      if (!want.tehsil_id || !theirs || theirs === want.tehsil_id) {
        out.push({
          territory_id: Number(r.territory_id),
          territory_name: r.territory_name,
          area: r.tehsil_name ? `${r.district_name} / ${r.tehsil_name}` : `${r.district_name} (whole district)`,
        });
      }
    }
  }
  return out;
};

const getCurrentHolder = async (conn, territoryId, forUpdate = false) => {
  const [rows] = await conn.query(
    `SELECT x.id, x.territory_id, x.employee_id, u.name AS employee_name, jr.name AS job_role,
            x.assigned_by, x.assigned_at
       FROM area_territory_assignments x
       JOIN users u ON u.id = x.employee_id
       LEFT JOIN job_roles jr ON jr.id = u.job_role_id
      WHERE x.territory_id = ? AND x.ended_at IS NULL
      ORDER BY x.id DESC LIMIT 1 ${forUpdate ? "FOR UPDATE" : ""}`,
    [territoryId],
  );
  return rows[0] || null;
};

// ------------------------------------------------------------------ writes
const insertTerritory = async (conn, { name, description, userId }) => {
  const [r] = await conn.query(
    "INSERT INTO area_territories (name, description, is_active, created_by) VALUES (?, ?, 1, ?)",
    [name, description || null, userId],
  );
  return r.insertId;
};

const updateTerritory = async (conn, id, { name, description, userId }) => {
  await conn.query(
    "UPDATE area_territories SET name = ?, description = ?, updated_by = ?, updated_at = NOW() WHERE id = ?",
    [name, description || null, userId, id],
  );
};

const setActive = async (conn, id, isActive, userId) => {
  await conn.query(
    "UPDATE area_territories SET is_active = ?, updated_by = ?, updated_at = NOW() WHERE id = ?",
    [isActive ? 1 : 0, userId, id],
  );
};

// returns the new area rows (with ids)
const addAreas = async (conn, territoryId, areas, userId) => {
  const out = [];
  for (const a of areas) {
    const [r] = await conn.query(
      `INSERT INTO area_territory_areas (territory_id, state_id, district_id, tehsil_id, village_id, added_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [territoryId, a.state_id, a.district_id, a.tehsil_id || null, a.village_id || null, userId],
    );
    out.push({ ...a, id: r.insertId });
  }
  return out;
};

const removeAreas = async (conn, areaIds, userId) => {
  if (!areaIds.length) return 0;
  const [r] = await conn.query(
    `UPDATE area_territory_areas SET removed_at = NOW(), removed_by = ?
      WHERE id IN (?) AND removed_at IS NULL`,
    [userId, areaIds],
  );
  return r.affectedRows || 0;
};

const startAssignment = async (conn, territoryId, employeeId, userId) => {
  const [r] = await conn.query(
    "INSERT INTO area_territory_assignments (territory_id, employee_id, assigned_by) VALUES (?, ?, ?)",
    [territoryId, employeeId, userId],
  );
  return r.insertId;
};

const endAssignment = async (conn, assignmentId, userId, reason) => {
  await conn.query(
    `UPDATE area_territory_assignments SET ended_at = NOW(), ended_by = ?, end_reason = ?
      WHERE id = ? AND ended_at IS NULL`,
    [userId, reason || null, assignmentId],
  );
};

// one employee_collection_areas row per territory area, at the territory's own level
// (whole district = district row, tehsil = tehsil row), whatever the employee's designation
const insertHolderRows = async (conn, territoryId, employeeId, areas, userId) => {
  if (!areas.length) return 0;
  const values = areas.map((a) => [
    employeeId, a.state_id, a.district_id, a.tehsil_id || null, a.village_id || null, userId, 1, 0, null, territoryId, a.id,
  ]);
  await conn.query(
    `INSERT INTO employee_collection_areas
       (employee_id, state_id, district_id, tehsil_id, village_id, assigned_by, is_active,
        is_override, override_reason, territory_id, territory_area_id)
     VALUES ?`,
    [values],
  );
  return values.length;
};

const deactivateHolderRowsForAreas = async (conn, areaIds) => {
  if (!areaIds.length) return 0;
  const [r] = await conn.query(
    "UPDATE employee_collection_areas SET is_active = 0 WHERE territory_area_id IN (?) AND is_active = 1",
    [areaIds],
  );
  return r.affectedRows || 0;
};

const deactivateHolderRows = async (conn, territoryId) => {
  const [r] = await conn.query(
    "UPDATE employee_collection_areas SET is_active = 0 WHERE territory_id = ? AND is_active = 1",
    [territoryId],
  );
  return r.affectedRows || 0;
};

const addLog = async (conn, territoryId, action, userId, detail = null, remarks = null) => {
  await conn.query(
    "INSERT INTO area_territory_log (territory_id, action, detail, remarks, acted_by) VALUES (?, ?, ?, ?, ?)",
    [territoryId, action, detail ? JSON.stringify(detail) : null, remarks || null, userId],
  );
};

// ------------------------------------------------------------------ lists / detail
const listTerritories = async ({ status = "active", search = "" } = {}) => {
  const where = [];
  const params = [];
  if (status === "active") where.push("tr.is_active = 1");
  else if (status === "inactive") where.push("tr.is_active = 0");
  if (search) {
    where.push("tr.name LIKE ?");
    params.push(`%${search}%`);
  }
  const [rows] = await db.query(
    `SELECT tr.id, tr.name, tr.description, tr.is_active, tr.created_at, tr.updated_at,
            cb.name AS created_by_name,
            (SELECT COUNT(*) FROM area_territory_areas a WHERE a.territory_id = tr.id AND a.removed_at IS NULL) AS area_count,
            (SELECT COUNT(DISTINCT a.state_id) FROM area_territory_areas a WHERE a.territory_id = tr.id AND a.removed_at IS NULL) AS state_count,
            (SELECT COUNT(*) FROM area_territory_areas a WHERE a.territory_id = tr.id AND a.removed_at IS NULL AND a.tehsil_id IS NOT NULL AND a.village_id IS NULL) AS tehsil_area_count,
            (SELECT COUNT(*) FROM area_territory_areas a WHERE a.territory_id = tr.id AND a.removed_at IS NULL AND a.village_id IS NOT NULL) AS village_area_count,
            x.employee_id, u.name AS employee_name, jr.name AS employee_job_role, x.assigned_at
       FROM area_territories tr
       LEFT JOIN users cb ON cb.id = tr.created_by
       LEFT JOIN area_territory_assignments x ON x.territory_id = tr.id AND x.ended_at IS NULL
       LEFT JOIN users u ON u.id = x.employee_id
       LEFT JOIN job_roles jr ON jr.id = u.job_role_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY tr.name`,
    params,
  );
  return rows;
};

// NEW (31 Dec 2026, Package 9): the districts of each territory for the list —
// territoryId -> [{ district_id, district_name, state_name, whole, tehsils, villages }]
const listTerritoryDistricts = async (territoryIds) => {
  const out = new Map();
  if (!territoryIds || !territoryIds.length) return out;
  const [rows] = await db.query(
    `SELECT a.territory_id, a.district_id, d.district_name_english AS district_name, s.state_name,
            SUM(CASE WHEN a.tehsil_id IS NULL AND a.village_id IS NULL THEN 1 ELSE 0 END) AS whole,
            COUNT(DISTINCT CASE WHEN a.tehsil_id IS NOT NULL AND a.village_id IS NULL THEN a.tehsil_id END) AS tehsils,
            COUNT(DISTINCT a.village_id) AS villages
       FROM area_territory_areas a
       LEFT JOIN geo_districts d ON d.id = a.district_id
       LEFT JOIN geo_states s ON s.id = a.state_id
      WHERE a.territory_id IN (?) AND a.removed_at IS NULL
      GROUP BY a.territory_id, a.district_id, d.district_name_english, s.state_name
      ORDER BY d.district_name_english`,
    [territoryIds],
  );
  for (const r of rows) {
    const k = Number(r.territory_id);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push({
      district_id: r.district_id ? Number(r.district_id) : null,
      district_name: r.district_name || "",
      state_name: r.state_name || "",
      whole: Number(r.whole || 0) > 0,
      tehsils: Number(r.tehsils || 0),
      villages: Number(r.villages || 0),
    });
  }
  return out;
};

const getTerritory = async (conn, id) => {
  const [rows] = await conn.query(
    `SELECT tr.*, cb.name AS created_by_name, ub.name AS updated_by_name
       FROM area_territories tr
       LEFT JOIN users cb ON cb.id = tr.created_by
       LEFT JOIN users ub ON ub.id = tr.updated_by
      WHERE tr.id = ?`,
    [id],
  );
  return rows[0] || null;
};

const getAssignmentHistory = async (conn, territoryId) => {
  const [rows] = await conn.query(
    `SELECT x.id, x.employee_id, u.name AS employee_name, jr.name AS job_role,
            x.assigned_by, ab.name AS assigned_by_name, x.assigned_at,
            x.ended_by, eb.name AS ended_by_name, x.ended_at, x.end_reason
       FROM area_territory_assignments x
       LEFT JOIN users u ON u.id = x.employee_id
       LEFT JOIN job_roles jr ON jr.id = u.job_role_id
       LEFT JOIN users ab ON ab.id = x.assigned_by
       LEFT JOIN users eb ON eb.id = x.ended_by
      WHERE x.territory_id = ?
      ORDER BY x.id DESC`,
    [territoryId],
  );
  return rows;
};

const getLog = async (conn, territoryId) => {
  const [rows] = await conn.query(
    `SELECT l.id, l.action, l.detail, l.remarks, l.acted_by, u.name AS acted_by_name, l.acted_at
       FROM area_territory_log l LEFT JOIN users u ON u.id = l.acted_by
      WHERE l.territory_id = ?
      ORDER BY l.id DESC`,
    [territoryId],
  );
  return rows.map((r) => {
    let detail = null;
    try { detail = r.detail ? JSON.parse(r.detail) : null; } catch (e) { detail = r.detail; }
    return { ...r, detail };
  });
};

const getTerritoriesOfEmployee = async (employeeId) => {
  const [rows] = await db.query(
    `SELECT tr.id, tr.name, x.assigned_at
       FROM area_territory_assignments x JOIN area_territories tr ON tr.id = x.territory_id
      WHERE x.employee_id = ? AND x.ended_at IS NULL
      ORDER BY tr.name`,
    [employeeId],
  );
  return rows;
};

// active employees for the assign picker (any designation)
const listAssignableEmployees = async (search = "") => {
  const params = [];
  let where = "u.is_active = 1";
  if (search) {
    where += " AND (u.name LIKE ? OR u.contact_no LIKE ?)";
    params.push(`%${search}%`, `%${search}%`);
  }
  const [rows] = await db.query(
    `SELECT u.id, u.name, u.contact_no, jr.name AS job_role, dp.name AS department
       FROM users u
       LEFT JOIN job_roles jr ON jr.id = u.job_role_id
       LEFT JOIN department dp ON dp.id = u.department_id
      WHERE ${where}
      ORDER BY u.name
      LIMIT 500`,
    params,
  );
  return rows;
};

module.exports = {
  lockTerritory, getAreaLock, releaseAreaLock, getActiveUser, resolveAreaInput,
  getCurrentAreas, getAllAreas, findOverlaps, findEmployeeConflicts, getCurrentHolder,
  insertTerritory, updateTerritory, setActive, addAreas, removeAreas,
  startAssignment, endAssignment, insertHolderRows, deactivateHolderRowsForAreas, deactivateHolderRows,
  addLog, listTerritories, listTerritoryDistricts, getTerritory, getAssignmentHistory, getLog, getTerritoriesOfEmployee,
  listAssignableEmployees,
};

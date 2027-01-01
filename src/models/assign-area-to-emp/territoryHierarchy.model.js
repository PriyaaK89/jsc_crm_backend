// models/assign-area-to-emp/territoryHierarchy.model.js — NEW (1 Jan 2027, Package 11)
// Territory hierarchy (SQL TH1): Named Territory → Area → Region → Zone.
//   territory_groups (Area / Region / Zone), territory_group_members (one parent only),
//   territory_group_heads (one current head; supervision only), territory_group_log.
// Reads the Named Territories (area_territories, their areas and holders) and never changes them.
// History is never deleted: removed members and ended heads keep their rows, every change is logged.
// Every write function takes the transaction connection `conn`.
const db = require("../../config/db");

// level -> what it is made of, and the words the screens use
const LEVELS = {
  AREA: { member: "TERRITORY", label: "Area", plural: "Areas", memberLabel: "Named Territory", memberPlural: "Named Territories", parent: "REGION" },
  REGION: { member: "AREA", label: "Region", plural: "Regions", memberLabel: "Area", memberPlural: "Areas", parent: "ZONE" },
  ZONE: { member: "REGION", label: "Zone", plural: "Zones", memberLabel: "Region", memberPlural: "Regions", parent: null },
};
const PARENT_OF_TYPE = { TERRITORY: "AREA", AREA: "REGION", REGION: "ZONE" };

const num = (v) => (v === null || v === undefined ? null : Number(v));

// ------------------------------------------------------------------ locks
// one database-wide lock for the hierarchy structure (who belongs to whom)
const LOCK = "territory_hierarchy";
const getLock = async (conn) => {
  const [[r]] = await conn.query("SELECT GET_LOCK(?, 10) AS got", [LOCK]);
  return Number(r && r.got) === 1;
};
const releaseLock = async (conn) => {
  try { await conn.query("SELECT RELEASE_LOCK(?) AS r", [LOCK]); } catch (e) { /* connection ends anyway */ }
};

// ------------------------------------------------------------------ single reads
const lockGroup = async (conn, id) => {
  const [rows] = await conn.query("SELECT * FROM territory_groups WHERE id = ? FOR UPDATE", [id]);
  return rows[0] || null;
};

const findActiveByName = async (conn, level, name, exceptId = 0) => {
  const [rows] = await conn.query(
    "SELECT id FROM territory_groups WHERE level = ? AND is_active = 1 AND LOWER(TRIM(name)) = LOWER(TRIM(?)) AND id <> ? LIMIT 1",
    [level, name, exceptId],
  );
  return rows[0] || null;
};

// the members of a given type that exist (TERRITORY: every Named Territory row; AREA / REGION: active groups)
const existingMembers = async (conn, type, ids) => {
  if (!ids.length) return [];
  if (type === "TERRITORY") {
    const [rows] = await conn.query("SELECT id, name, is_active FROM area_territories WHERE id IN (?)", [ids]);
    return rows.map((r) => ({ id: Number(r.id), name: r.name, is_active: Number(r.is_active) === 1 }));
  }
  const [rows] = await conn.query(
    "SELECT id, name, is_active FROM territory_groups WHERE id IN (?) AND level = ?",
    [ids, type],
  );
  return rows.map((r) => ({ id: Number(r.id), name: r.name, is_active: Number(r.is_active) === 1 }));
};

// current parent of each member: Map(member_id -> { group_id, group_name })
const currentParents = async (conn, type, ids) => {
  const out = new Map();
  if (!ids.length) return out;
  const [rows] = await conn.query(
    `SELECT m.member_id, m.group_id, g.name AS group_name
       FROM territory_group_members m JOIN territory_groups g ON g.id = m.group_id
      WHERE m.member_type = ? AND m.member_id IN (?) AND m.removed_at IS NULL`,
    [type, ids],
  );
  rows.forEach((r) => out.set(Number(r.member_id), { group_id: Number(r.group_id), group_name: r.group_name }));
  return out;
};

const currentMembers = async (conn, groupId) => {
  const [rows] = await conn.query(
    "SELECT id, member_type, member_id, added_at FROM territory_group_members WHERE group_id = ? AND removed_at IS NULL ORDER BY id",
    [groupId],
  );
  return rows.map((r) => ({ row_id: Number(r.id), member_type: r.member_type, member_id: Number(r.member_id), added_at: r.added_at }));
};

const getCurrentHead = async (conn, groupId, forUpdate = false) => {
  const [rows] = await conn.query(
    `SELECT h.id, h.employee_id, u.name AS employee_name, jr.name AS job_role, h.assigned_at
       FROM territory_group_heads h
       LEFT JOIN users u ON u.id = h.employee_id
       LEFT JOIN job_roles jr ON jr.id = u.job_role_id
      WHERE h.group_id = ? AND h.ended_at IS NULL
      ORDER BY h.id DESC LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`,
    [groupId],
  );
  return rows[0] || null;
};

const getActiveUser = async (conn, userId) => {
  const [rows] = await conn.query(
    `SELECT u.id, u.name, u.is_active, jr.name AS job_role
       FROM users u LEFT JOIN job_roles jr ON jr.id = u.job_role_id WHERE u.id = ?`,
    [userId],
  );
  const u = rows[0];
  return u && Number(u.is_active) === 1 ? u : null;
};

// ------------------------------------------------------------------ writes
const insertGroup = async (conn, { level, name, code, description, userId }) => {
  const [r] = await conn.query(
    "INSERT INTO territory_groups (level, name, code, description, is_active, created_by) VALUES (?, ?, ?, ?, 1, ?)",
    [level, name, code || null, description || null, userId],
  );
  return Number(r.insertId);
};

const updateGroup = async (conn, id, { name, code, description, userId }) => {
  await conn.query(
    "UPDATE territory_groups SET name = ?, code = ?, description = ?, updated_by = ?, updated_at = NOW() WHERE id = ?",
    [name, code || null, description || null, userId, id],
  );
};

const archiveGroup = async (conn, id, userId, reason) => {
  await conn.query(
    "UPDATE territory_groups SET is_active = 0, archived_by = ?, archived_at = NOW(), archive_reason = ?, updated_by = ?, updated_at = NOW() WHERE id = ?",
    [userId, reason, userId, id],
  );
};

const addMembers = async (conn, groupId, type, ids, userId) => {
  for (const id of ids) {
    await conn.query(
      "INSERT INTO territory_group_members (group_id, member_type, member_id, added_by) VALUES (?, ?, ?, ?)",
      [groupId, type, id, userId],
    );
  }
};

const removeMemberRows = async (conn, rowIds, userId) => {
  if (!rowIds.length) return;
  await conn.query(
    "UPDATE territory_group_members SET removed_at = NOW(), removed_by = ? WHERE id IN (?) AND removed_at IS NULL",
    [userId, rowIds],
  );
};

// the group's own membership in its parent (when it is archived)
const removeFromParent = async (conn, type, id, userId) => {
  const [r] = await conn.query(
    "UPDATE territory_group_members SET removed_at = NOW(), removed_by = ? WHERE member_type = ? AND member_id = ? AND removed_at IS NULL",
    [userId, type, id],
  );
  return Number(r.affectedRows || 0);
};

const startHead = async (conn, groupId, employeeId, userId) => {
  const [r] = await conn.query(
    "INSERT INTO territory_group_heads (group_id, employee_id, assigned_by) VALUES (?, ?, ?)",
    [groupId, employeeId, userId],
  );
  return Number(r.insertId);
};

const endHead = async (conn, headId, userId, reason) => {
  await conn.query(
    "UPDATE territory_group_heads SET ended_at = NOW(), ended_by = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL",
    [userId, reason || null, headId],
  );
};

const addLog = async (conn, groupId, action, userId, detail = null, remarks = null) => {
  await conn.query(
    "INSERT INTO territory_group_log (group_id, action, detail, remarks, acted_by) VALUES (?, ?, ?, ?, ?)",
    [groupId, action, detail ? JSON.stringify(detail) : null, remarks, userId],
  );
};

// ------------------------------------------------------------------ the whole structure
// Everything the screens need in 5 queries:
//   groups (active), members (current), heads (current), Named Territories (all, with holder and
//   districts). The controller builds the tree and the roll-up counts from these.
const loadStructure = async (runner = db) => {
  const [groups] = await runner.query(
    `SELECT g.id, g.level, g.name, g.code, g.description, g.created_at, g.updated_at, cb.name AS created_by_name
       FROM territory_groups g LEFT JOIN users cb ON cb.id = g.created_by
      WHERE g.is_active = 1
      ORDER BY g.name`,
  );
  const [members] = await runner.query(
    `SELECT m.group_id, m.member_type, m.member_id, m.added_at
       FROM territory_group_members m JOIN territory_groups g ON g.id = m.group_id AND g.is_active = 1
      WHERE m.removed_at IS NULL
      ORDER BY m.id`,
  );
  const [heads] = await runner.query(
    `SELECT h.group_id, h.employee_id, u.name AS employee_name, u.contact_no, jr.name AS job_role, h.assigned_at
       FROM territory_group_heads h
       JOIN territory_groups g ON g.id = h.group_id AND g.is_active = 1
       LEFT JOIN users u ON u.id = h.employee_id
       LEFT JOIN job_roles jr ON jr.id = u.job_role_id
      WHERE h.ended_at IS NULL`,
  );
  const [territories] = await runner.query(
    `SELECT tr.id, tr.name, tr.is_active,
            x.employee_id, u.name AS employee_name, jr.name AS employee_job_role,
            (SELECT COUNT(*) FROM area_territory_areas a WHERE a.territory_id = tr.id AND a.removed_at IS NULL) AS area_count
       FROM area_territories tr
       LEFT JOIN area_territory_assignments x ON x.territory_id = tr.id AND x.ended_at IS NULL
       LEFT JOIN users u ON u.id = x.employee_id
       LEFT JOIN job_roles jr ON jr.id = u.job_role_id
      ORDER BY tr.name`,
  );
  const [districts] = await runner.query(
    `SELECT DISTINCT a.territory_id, a.district_id, d.district_name_english AS district_name, s.state_name
       FROM area_territory_areas a
       LEFT JOIN geo_districts d ON d.id = a.district_id
       LEFT JOIN geo_states s ON s.id = a.state_id
      WHERE a.removed_at IS NULL`,
  );
  return { groups, members, heads, territories, districts };
};

const getGroup = async (conn, id) => {
  const [rows] = await conn.query(
    `SELECT g.*, cb.name AS created_by_name, ub.name AS updated_by_name, ab.name AS archived_by_name
       FROM territory_groups g
       LEFT JOIN users cb ON cb.id = g.created_by
       LEFT JOIN users ub ON ub.id = g.updated_by
       LEFT JOIN users ab ON ab.id = g.archived_by
      WHERE g.id = ?`,
    [id],
  );
  return rows[0] || null;
};

const getHeadHistory = async (conn, groupId) => {
  const [rows] = await conn.query(
    `SELECT h.id, h.employee_id, u.name AS employee_name, jr.name AS job_role,
            h.assigned_at, ab.name AS assigned_by_name, h.ended_at, eb.name AS ended_by_name, h.end_reason
       FROM territory_group_heads h
       LEFT JOIN users u ON u.id = h.employee_id
       LEFT JOIN job_roles jr ON jr.id = u.job_role_id
       LEFT JOIN users ab ON ab.id = h.assigned_by
       LEFT JOIN users eb ON eb.id = h.ended_by
      WHERE h.group_id = ?
      ORDER BY h.id DESC`,
    [groupId],
  );
  return rows;
};

const getLog = async (conn, groupId) => {
  const [rows] = await conn.query(
    `SELECT l.id, l.action, l.detail, l.remarks, u.name AS acted_by_name, l.acted_at
       FROM territory_group_log l LEFT JOIN users u ON u.id = l.acted_by
      WHERE l.group_id = ?
      ORDER BY l.id DESC`,
    [groupId],
  );
  return rows.map((r) => {
    let detail = null;
    try { detail = r.detail ? JSON.parse(r.detail) : null; } catch (e) { detail = r.detail; }
    return { ...r, detail };
  });
};

// NEW: the groups an employee heads now (APK "My Territories") and the Named Territories he holds
const getHeadedGroupIds = async (employeeId) => {
  const [rows] = await db.query(
    `SELECT h.group_id FROM territory_group_heads h JOIN territory_groups g ON g.id = h.group_id AND g.is_active = 1
      WHERE h.employee_id = ? AND h.ended_at IS NULL`,
    [employeeId],
  );
  return rows.map((r) => Number(r.group_id));
};

module.exports = {
  LEVELS, PARENT_OF_TYPE, num,
  getLock, releaseLock, lockGroup, findActiveByName, existingMembers, currentParents, currentMembers,
  getCurrentHead, getActiveUser,
  insertGroup, updateGroup, archiveGroup, addMembers, removeMemberRows, removeFromParent,
  startHead, endHead, addLog,
  loadStructure, getGroup, getHeadHistory, getLog, getHeadedGroupIds,
};

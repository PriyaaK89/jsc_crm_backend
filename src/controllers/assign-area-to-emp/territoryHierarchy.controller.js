// controllers/assign-area-to-emp/territoryHierarchy.controller.js — NEW (1 Jan 2027, Package 11)
// Business Development → Assign Area → Territory hierarchy:
//   Named Territory → Area → Region → Zone
//   * an Area merges two or more Named Territories, a Region two or more Areas, a Zone two or more Regions
//   * each member has ONE parent at a time (a Named Territory is in one Area, an Area in one Region ...)
//   * an Area / Region / Zone can be headed by one employee (any designation). This is SUPERVISION
//     ONLY: it gives no areas in Assign Area and changes no beat / dealer access; the Named Territories
//     keep their own holders exactly as today.
// Permissions (routes): VIEW_AREA_ASSIGNMENT / UPDATE_AREA_ASSIGNMENT (Admin / Super Admin pass);
// GET /territory-hierarchy/mine only needs a login (the employee's own groups).
// Safety: every change runs in one transaction with a database lock on the structure (GET_LOCK) and
// the group row locked (FOR UPDATE); the UNIQUE keys of SQL TH1 refuse any duplicate that still
// collides; history is never deleted (removed members / ended heads keep their rows, all logged).
// Needs sql/TH1. Without it the read endpoints answer { set_up: false } and changes are refused.
const db = require("../../config/db");
const model = require("../../models/assign-area-to-emp/territoryHierarchy.model");

const { LEVELS, PARENT_OF_TYPE } = model;
const MAX_MEMBERS = 300;
const an = (word) => (/^[AEIOU]/i.test(word) ? `an ${word}` : `a ${word}`);
const An = (word) => an(word).replace(/^a/, "A");

class AppError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const NO_TABLE = (e) => e && (e.code === "ER_NO_SUCH_TABLE" || /no such table|doesn't exist/i.test(String(e.message || "")));
const NOT_SET_UP = "The territory hierarchy is not set up yet: please ask the admin to run sql/TH1_territory_hierarchy.sql.";

const toId = (v, label) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new AppError(400, `Invalid ${label}`);
  return n;
};
const clean = (v, max) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, max);
const levelOf = (v) => {
  const l = String(v || "").trim().toUpperCase();
  if (!LEVELS[l]) throw new AppError(400, "Level must be AREA, REGION or ZONE");
  return l;
};
const cleanCode = (v) => {
  const c = String(v ?? "").trim().toUpperCase().slice(0, 30);
  if (c && !/^[A-Z0-9][A-Z0-9 _/-]*$/.test(c)) throw new AppError(400, "Code may use letters, numbers, space, - _ /");
  return c;
};
const idList = (raw) => {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" && raw.trim() ? JSON.parse(raw) : [];
  if (!Array.isArray(list)) throw new AppError(400, "member_ids must be a list");
  const ids = [...new Set(list.map((x) => Number(x)))];
  if (ids.some((n) => !Number.isInteger(n) || n <= 0)) throw new AppError(400, "Invalid member id");
  if (ids.length > MAX_MEMBERS) throw new AppError(400, `At most ${MAX_MEMBERS} members`);
  return ids;
};

const fail = (res, error, what) => {
  if (error instanceof AppError) return res.status(error.status).json({ success: false, message: error.message, ...error.extra });
  if (NO_TABLE(error)) return res.status(409).json({ success: false, message: NOT_SET_UP, set_up: false });
  if (error && error.code === "ER_DUP_ENTRY") {
    return res.status(409).json({ success: false, message: "Someone else changed the same item just now. Please refresh and try again." });
  }
  console.error(`territory hierarchy ${what}:`, error);
  return res.status(500).json({ success: false, message: `Could not ${what}` });
};

const inTx = async (fn) => {
  const conn = await db.getConnection();
  let locked = false;
  try {
    locked = await model.getLock(conn);
    if (!locked) throw new AppError(409, "The territory hierarchy is being changed by someone else. Please try again.");
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) {
    try { await conn.rollback(); } catch (x) { /* ignore */ }
    throw e;
  } finally {
    if (locked) await model.releaseLock(conn);
    conn.release();
  }
};

// ================================================================== structure -> tree
const person = (id, name, jobRole, since) => (id ? { employee_id: Number(id), name: name || "", job_role: jobRole || "", since: since || null } : null);

// { groups: Map, territories: Map } with parents, members and roll-up counts
const buildIndex = (s) => {
  const territories = new Map();
  for (const t of s.territories) {
    territories.set(Number(t.id), {
      type: "TERRITORY",
      id: Number(t.id),
      name: t.name,
      is_active: Number(t.is_active) === 1,
      holder: person(t.employee_id, t.employee_name, t.employee_job_role),
      area_count: Number(t.area_count || 0),
      districts: [],
      states: [],
      parent: null,
    });
  }
  for (const d of s.districts) {
    const t = territories.get(Number(d.territory_id));
    if (!t) continue;
    if (d.district_name && !t.districts.includes(d.district_name)) t.districts.push(d.district_name);
    if (d.state_name && !t.states.includes(d.state_name)) t.states.push(d.state_name);
  }
  const groups = new Map();
  for (const g of s.groups) {
    groups.set(Number(g.id), {
      type: g.level,
      id: Number(g.id),
      level: g.level,
      level_label: LEVELS[g.level] ? LEVELS[g.level].label : g.level,
      name: g.name,
      code: g.code || "",
      description: g.description || "",
      created_by_name: g.created_by_name || "",
      created_at: g.created_at,
      updated_at: g.updated_at,
      head: null,
      parent: null,
      members: [],
    });
  }
  for (const h of s.heads) {
    const g = groups.get(Number(h.group_id));
    if (g) g.head = person(h.employee_id, h.employee_name, h.job_role, h.assigned_at);
  }
  for (const m of s.members) {
    const g = groups.get(Number(m.group_id));
    if (!g) continue;
    const child = m.member_type === "TERRITORY" ? territories.get(Number(m.member_id)) : groups.get(Number(m.member_id));
    if (!child) continue;
    g.members.push({ type: m.member_type, id: Number(m.member_id) });
    child.parent = { id: g.id, level: g.level, name: g.name };
  }
  // roll-up: every Named Territory / district / holder under a group
  const rollup = (g, seen = new Set()) => {
    if (g._roll) return g._roll;
    if (seen.has(g.id)) return { territories: new Set(), groups: new Set() };
    seen.add(g.id);
    const out = { territories: new Set(), groups: new Set() };
    for (const m of g.members) {
      if (m.type === "TERRITORY") out.territories.add(m.id);
      else {
        out.groups.add(m.id);
        const sub = rollup(groups.get(m.id), seen);
        sub.territories.forEach((x) => out.territories.add(x));
        sub.groups.forEach((x) => out.groups.add(x));
      }
    }
    g._roll = out;
    return out;
  };
  for (const g of groups.values()) {
    const r = rollup(g);
    const terrs = [...r.territories].map((id) => territories.get(id)).filter(Boolean);
    const subs = [...r.groups].map((id) => groups.get(id)).filter(Boolean);
    const districts = new Set();
    const states = new Set();
    const holders = new Set();
    terrs.forEach((t) => {
      t.districts.forEach((d) => districts.add(d));
      t.states.forEach((x) => states.add(x));
      if (t.holder) holders.add(t.holder.employee_id);
    });
    g.counts = {
      members: g.members.length,
      regions: subs.filter((x) => x.level === "REGION").length,
      areas: subs.filter((x) => x.level === "AREA").length,
      territories: terrs.length,
      territories_without_holder: terrs.filter((t) => !t.holder).length,
      districts: districts.size,
      holders: holders.size,
      groups_without_head: subs.filter((x) => !x.head).length,
    };
    g.states = [...states].sort();
  }
  return { groups, territories };
};

const nameOf = (idx, m) => {
  const x = m.type === "TERRITORY" ? idx.territories.get(m.id) : idx.groups.get(m.id);
  return x ? x.name : `#${m.id}`;
};

// a group for the list: members with names, no internal fields
const groupOut = (idx, g) => {
  const { _roll, ...rest } = g;
  return { ...rest, members: g.members.map((m) => ({ ...m, name: nameOf(idx, m) })) };
};

// a group with its whole subtree (APK)
const nest = (idx, g) => ({
  ...groupOut(idx, g),
  children: g.members.map((m) => (m.type === "TERRITORY" ? idx.territories.get(m.id) : nest(idx, idx.groups.get(m.id)))).filter(Boolean),
});

const summaryOf = (idx) => {
  const gs = [...idx.groups.values()];
  const activeTerrs = [...idx.territories.values()].filter((t) => t.is_active);
  return {
    zones: gs.filter((g) => g.level === "ZONE").length,
    regions: gs.filter((g) => g.level === "REGION").length,
    areas: gs.filter((g) => g.level === "AREA").length,
    territories: activeTerrs.length,
    territories_in_areas: activeTerrs.filter((t) => t.parent).length,
    areas_in_regions: gs.filter((g) => g.level === "AREA" && g.parent).length,
    regions_in_zones: gs.filter((g) => g.level === "REGION" && g.parent).length,
    without_head: gs.filter((g) => !g.head).length,
  };
};

// ================================================================== READ
// GET /territory-hierarchy -> { set_up, summary, levels, groups: [...], territories: [...] }
exports.getHierarchy = async (req, res) => {
  try {
    let s;
    try {
      s = await model.loadStructure();
    } catch (e) {
      if (NO_TABLE(e)) return res.status(200).json({ success: true, set_up: false, message: NOT_SET_UP, data: null });
      throw e;
    }
    const idx = buildIndex(s);
    return res.status(200).json({
      success: true,
      set_up: true,
      data: {
        summary: summaryOf(idx),
        levels: LEVELS,
        groups: [...idx.groups.values()].map((g) => groupOut(idx, g)),
        territories: [...idx.territories.values()],
      },
    });
  } catch (error) {
    return fail(res, error, "load the territory hierarchy");
  }
};

// GET /territory-hierarchy/groups/:id -> { group (with subtree), head_history, log }
exports.getGroup = async (req, res) => {
  try {
    const id = toId(req.params.id, "id");
    const row = await model.getGroup(db, id);
    if (!row) return res.status(404).json({ success: false, message: "Not found" });
    const idx = buildIndex(await model.loadStructure());
    const g = idx.groups.get(id);
    return res.status(200).json({
      success: true,
      data: {
        group: g ? nest(idx, g) : {
          id, level: row.level, level_label: LEVELS[row.level] ? LEVELS[row.level].label : row.level, name: row.name, code: row.code || "",
          description: row.description || "", is_active: false, archived_at: row.archived_at, archived_by_name: row.archived_by_name, archive_reason: row.archive_reason, children: [],
        },
        head_history: await model.getHeadHistory(db, id),
        log: await model.getLog(db, id),
      },
    });
  } catch (error) {
    return fail(res, error, "load the details");
  }
};

// GET /territory-hierarchy/mine -> the groups the logged-in employee heads (with everything under
// them) and the Named Territories he holds with their Area / Region / Zone. Read only (APK + CRM).
exports.getMine = async (req, res) => {
  try {
    let s;
    try {
      s = await model.loadStructure();
    } catch (e) {
      if (NO_TABLE(e)) return res.status(200).json({ success: true, set_up: false, data: { headed: [], held: [] } });
      throw e;
    }
    const me = Number(req.user.id);
    const idx = buildIndex(s);
    const order = { ZONE: 0, REGION: 1, AREA: 2 };
    const headedIds = new Set(await model.getHeadedGroupIds(me));
    const headed = [...headedIds]
      .map((id) => idx.groups.get(id))
      .filter(Boolean)
      // a group under another group he heads is shown inside that one, not twice
      .filter((g) => {
        let p = g.parent;
        while (p) {
          if (headedIds.has(p.id)) return false;
          p = (idx.groups.get(p.id) || {}).parent;
        }
        return true;
      })
      .sort((a, b) => order[a.level] - order[b.level] || a.name.localeCompare(b.name))
      .map((g) => nest(idx, g));
    const chainOf = (node) => {
      const out = [];
      let p = node.parent;
      while (p) {
        const g = idx.groups.get(p.id);
        if (!g) break;
        out.push({ level: g.level, level_label: g.level_label, id: g.id, name: g.name, head: g.head });
        p = g.parent;
      }
      return out;
    };
    const held = [...idx.territories.values()]
      .filter((t) => t.is_active && t.holder && t.holder.employee_id === me)
      .map((t) => ({ ...t, chain: chainOf(t) }));
    return res.status(200).json({ success: true, set_up: true, data: { headed, held } });
  } catch (error) {
    return fail(res, error, "load your territories");
  }
};

// ================================================================== WRITE helpers
// checks the members to ADD: they exist, are active, are of the right type and have no other parent
const checkNewMembers = async (conn, level, ids, groupId = 0) => {
  const type = LEVELS[level].member;
  const word = LEVELS[level].memberLabel;
  if (!ids.length) return [];
  const found = await model.existingMembers(conn, type, ids);
  const byId = new Map(found.map((f) => [f.id, f]));
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length) throw new AppError(400, `${word} not found: #${missing.join(", #")}`);
  const inactive = found.filter((f) => !f.is_active);
  if (inactive.length) throw new AppError(400, `${word} not active: ${inactive.map((f) => f.name).join(", ")}`);
  const parents = await model.currentParents(conn, type, ids);
  const taken = ids.filter((id) => parents.has(id) && parents.get(id).group_id !== groupId);
  if (taken.length) {
    const list = taken.map((id) => `${byId.get(id).name} (in ${parents.get(id).group_name})`).join(", ");
    throw new AppError(409, `Already in another ${LEVELS[PARENT_OF_TYPE[type]].label}: ${list}. Remove it from there first (one parent only).`, {
      taken: taken.map((id) => ({ id, name: byId.get(id).name, parent: parents.get(id) })),
    });
  }
  return found;
};

const assignHeadTx = async (conn, g, employeeId, reason, userId) => {
  const user = await model.getActiveUser(conn, employeeId);
  if (!user) throw new AppError(400, "Select an active employee");
  const current = await model.getCurrentHead(conn, g.id, true);
  if (current && Number(current.employee_id) === employeeId) throw new AppError(400, `${user.name} already heads ${g.name}`);
  if (current) {
    if (clean(reason, 255).length < 3) throw new AppError(400, "Enter the reason for changing the head");
    await model.endHead(conn, current.id, userId, clean(reason, 255));
  }
  await model.startHead(conn, g.id, employeeId, userId);
  await model.addLog(conn, g.id, current ? "HEAD_CHANGED" : "HEAD_ASSIGNED", userId, {
    employee_id: employeeId, employee_name: user.name,
    ...(current ? { from_employee_id: Number(current.employee_id), from_employee_name: current.employee_name } : {}),
  }, current ? clean(reason, 255) : null);
  return user;
};

// ================================================================== CREATE
// POST /territory-hierarchy/groups { level, name, code?, description?, member_ids: [..2+], head_employee_id? }
exports.createGroup = async (req, res) => {
  try {
    const me = Number(req.user.id);
    const level = levelOf(req.body.level);
    const L = LEVELS[level];
    const name = clean(req.body.name, 150);
    if (name.length < 2) throw new AppError(400, `Enter the ${L.label} name`);
    const code = cleanCode(req.body.code);
    const description = clean(req.body.description, 500);
    const ids = idList(req.body.member_ids);
    if (ids.length < 2) throw new AppError(400, `Select at least two ${L.memberPlural} to merge into ${an(L.label)}`);
    const headId = req.body.head_employee_id ? toId(req.body.head_employee_id, "employee") : null;

    const out = await inTx(async (conn) => {
      if (await model.findActiveByName(conn, level, name)) throw new AppError(409, `${An(L.label)} named "${name}" already exists`);
      const found = await checkNewMembers(conn, level, ids);
      const id = await model.insertGroup(conn, { level, name, code, description, userId: me });
      await model.addMembers(conn, id, L.member, ids, me);
      await model.addLog(conn, id, "CREATED", me, { level, name, code, members: found.map((f) => f.name) });
      let head = null;
      if (headId) head = await assignHeadTx(conn, { id, name }, headId, "", me);
      return { id, head };
    });
    return res.status(201).json({ success: true, message: `${L.label} "${name}" created${out.head ? ` and assigned to ${out.head.name}` : ""}`, id: out.id });
  } catch (error) {
    return fail(res, error, "create it");
  }
};

// ================================================================== UPDATE
// PUT /territory-hierarchy/groups/:id { name, code?, description?, member_ids }
exports.updateGroup = async (req, res) => {
  try {
    const me = Number(req.user.id);
    const id = toId(req.params.id, "id");
    const out = await inTx(async (conn) => {
      const g = await model.lockGroup(conn, id);
      if (!g || Number(g.is_active) !== 1) throw new AppError(404, "Not found (or archived)");
      const L = LEVELS[g.level];
      const name = req.body.name === undefined ? g.name : clean(req.body.name, 150);
      if (name.length < 2) throw new AppError(400, `Enter the ${L.label} name`);
      const code = req.body.code === undefined ? g.code || "" : cleanCode(req.body.code);
      const description = req.body.description === undefined ? g.description || "" : clean(req.body.description, 500);
      if (name.toLowerCase() !== String(g.name).toLowerCase() && (await model.findActiveByName(conn, g.level, name, id))) {
        throw new AppError(409, `${An(L.label)} named "${name}" already exists`);
      }
      const changes = [];
      if (name !== g.name || (code || "") !== (g.code || "") || (description || "") !== (g.description || "")) {
        await model.updateGroup(conn, id, { name, code, description, userId: me });
        await model.addLog(conn, id, "UPDATED", me, {
          from: { name: g.name, code: g.code || "", description: g.description || "" }, to: { name, code, description },
        });
        changes.push("details");
      }
      if (req.body.member_ids !== undefined) {
        const wanted = idList(req.body.member_ids);
        if (!wanted.length) throw new AppError(400, `${An(L.label)} needs at least one ${L.memberLabel}. To dissolve it, use Archive.`);
        const current = await model.currentMembers(conn, id);
        const currentIds = new Set(current.map((c) => c.member_id));
        const toAdd = wanted.filter((x) => !currentIds.has(x));
        const toRemove = current.filter((c) => !wanted.includes(c.member_id));
        const added = await checkNewMembers(conn, g.level, toAdd, id);
        if (toAdd.length) {
          await model.addMembers(conn, id, L.member, toAdd, me);
          await model.addLog(conn, id, "MEMBERS_ADDED", me, { members: added.map((f) => f.name) });
          changes.push(`${toAdd.length} added`);
        }
        if (toRemove.length) {
          const names = await model.existingMembers(conn, L.member, toRemove.map((r) => r.member_id));
          await model.removeMemberRows(conn, toRemove.map((r) => r.row_id), me);
          await model.addLog(conn, id, "MEMBERS_REMOVED", me, { members: names.map((f) => f.name) });
          changes.push(`${toRemove.length} removed`);
        }
      }
      return { name, label: L.label, changes };
    });
    return res.status(200).json({
      success: true,
      message: out.changes.length ? `${out.label} "${out.name}" saved (${out.changes.join(", ")})` : "Nothing changed",
    });
  } catch (error) {
    return fail(res, error, "save it");
  }
};

// ================================================================== HEAD
// POST /territory-hierarchy/groups/:id/head { employee_id, reason? (required to change the head) }
exports.assignHead = async (req, res) => {
  try {
    const me = Number(req.user.id);
    const id = toId(req.params.id, "id");
    const employeeId = toId(req.body.employee_id, "employee");
    const out = await inTx(async (conn) => {
      const g = await model.lockGroup(conn, id);
      if (!g || Number(g.is_active) !== 1) throw new AppError(404, "Not found (or archived)");
      const user = await assignHeadTx(conn, g, employeeId, req.body.reason, me);
      return { g, user };
    });
    return res.status(200).json({ success: true, message: `${out.user.name} now heads ${LEVELS[out.g.level].label} "${out.g.name}"` });
  } catch (error) {
    return fail(res, error, "assign the head");
  }
};

// POST /territory-hierarchy/groups/:id/unassign-head { reason }
exports.unassignHead = async (req, res) => {
  try {
    const me = Number(req.user.id);
    const id = toId(req.params.id, "id");
    const reason = clean(req.body.reason, 255);
    if (reason.length < 3) throw new AppError(400, "Enter the reason");
    const out = await inTx(async (conn) => {
      const g = await model.lockGroup(conn, id);
      if (!g || Number(g.is_active) !== 1) throw new AppError(404, "Not found (or archived)");
      const current = await model.getCurrentHead(conn, id, true);
      if (!current) throw new AppError(400, "Nobody heads it now");
      await model.endHead(conn, current.id, me, reason);
      await model.addLog(conn, id, "HEAD_REMOVED", me, { employee_id: Number(current.employee_id), employee_name: current.employee_name }, reason);
      return { g, current };
    });
    return res.status(200).json({ success: true, message: `${out.current.employee_name} no longer heads "${out.g.name}"` });
  } catch (error) {
    return fail(res, error, "remove the head");
  }
};

// ================================================================== ARCHIVE
// POST /territory-hierarchy/groups/:id/archive { reason }
// Dissolves it: its members become free (they are kept, with their own heads / holders), it leaves
// its parent, its head ends. Nothing is deleted.
exports.archiveGroup = async (req, res) => {
  try {
    const me = Number(req.user.id);
    const id = toId(req.params.id, "id");
    const reason = clean(req.body.reason, 255);
    if (reason.length < 3) throw new AppError(400, "Enter the reason");
    const out = await inTx(async (conn) => {
      const g = await model.lockGroup(conn, id);
      if (!g || Number(g.is_active) !== 1) throw new AppError(404, "Not found (or already archived)");
      const members = await model.currentMembers(conn, id);
      await model.removeMemberRows(conn, members.map((m) => m.row_id), me);
      const leftParent = await model.removeFromParent(conn, g.level, id, me);
      const head = await model.getCurrentHead(conn, id, true);
      if (head) await model.endHead(conn, head.id, me, `Archived: ${reason}`);
      await model.archiveGroup(conn, id, me, reason);
      await model.addLog(conn, id, "ARCHIVED", me, {
        members_released: members.length, left_parent: leftParent > 0, head_ended: head ? head.employee_name : null,
      }, reason);
      return { g, released: members.length };
    });
    return res.status(200).json({
      success: true,
      message: `${LEVELS[out.g.level].label} "${out.g.name}" archived; ${out.released} ${out.released === 1 ? LEVELS[out.g.level].memberLabel : LEVELS[out.g.level].memberPlural} released`,
    });
  } catch (error) {
    return fail(res, error, "archive it");
  }
};

exports._internals = { buildIndex, summaryOf, nest };

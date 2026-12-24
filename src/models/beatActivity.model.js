// models/beatActivity.model.js — NEW (Package V: employee self-service beats, Dec 2026)
// History of beats an employee created for himself (beats.created_by = beats.assigned_user_id) and
// of every later change to them - by the employee, his reporting managers or the office.
// Table beat_activity_log (SQL V1). Before V1 is run nothing is written and the list answers
// "not installed"; creating / editing beats never depends on this file (every write is best effort).
const db = require("../config/db");

const ACTIONS = Object.freeze(["CREATED", "EDITED", "DEACTIVATED", "ACTIVATED"]);

// ------------------------------------------------------------------ schema probe
// found = remembered; missing = probed again after 60 s (same rule as beatArea.model.js)
let probeState = null;
const hasActivityLog = async () => {
  if (probeState && (probeState.ok || Date.now() - probeState.at < 60000)) return probeState.ok;
  let ok = false;
  try {
    await db.query(
      "SELECT id, beat_id, employee_id, actor_id, actor_kind, action, beat_name, summary_before, summary_after, created_at FROM beat_activity_log LIMIT 0",
    );
    ok = true;
  } catch (e) {
    ok = false;
  }
  probeState = { ok, at: Date.now() };
  return ok;
};

// ------------------------------------------------------------------ people
// managers above the employee (users.reporting_under), nearest first; stops loops
const getUplineIds = async (userId) => {
  const out = [];
  const seen = new Set([Number(userId)]);
  let current = Number(userId);
  for (let depth = 0; depth < 12; depth++) {
    const [rows] = await db.query("SELECT reporting_under FROM users WHERE id = ?", [current]);
    const up = rows[0] && rows[0].reporting_under ? Number(rows[0].reporting_under) : null;
    if (!up || seen.has(up)) break;
    seen.add(up);
    out.push(up);
    current = up;
  }
  return out;
};

const getAdminIds = async () => {
  const [rows] = await db.query(
    `SELECT u.id FROM users u
     INNER JOIN roles r ON r.id = u.role_id
     WHERE u.is_active = 1 AND r.name IN ('ADMIN', 'SUPER_ADMIN')`,
  );
  return rows.map((r) => Number(r.id));
};

const getActiveUserIds = async (ids) => {
  const list = [...new Set((ids || []).map(Number).filter(Boolean))];
  if (!list.length) return [];
  const [rows] = await db.query("SELECT id FROM users WHERE id IN (?) AND is_active = 1", [list]);
  return rows.map((r) => Number(r.id));
};

// who hears about an employee's own beat: the employee, every manager above him, Admin / Super Admin.
// (A VIEW_BEATS / MANAGE_BEATS holder sees an employee's beats only when the employee is in his
// team, i.e. when he is one of these managers - so he is included through the upline.)
const recipientsFor = async (employeeId) => {
  const [upline, admins] = await Promise.all([getUplineIds(employeeId), getAdminIds()]);
  return getActiveUserIds([Number(employeeId), ...upline, ...admins]);
};

const getUserName = async (id) => {
  const [rows] = await db.query("SELECT name FROM users WHERE id = ?", [id]);
  return rows[0] ? rows[0].name || "" : "";
};

// ------------------------------------------------------------------ write (best effort)
const toText = (v) => (v === null || v === undefined ? null : JSON.stringify(v));

const record = async ({ beatId, employeeId, actorId, actorKind, action, beatName, before, after }) => {
  try {
    if (!ACTIONS.includes(action)) return;
    if (!(await hasActivityLog())) return;
    await db.query(
      `INSERT INTO beat_activity_log
         (beat_id, employee_id, actor_id, actor_kind, action, beat_name, summary_before, summary_after)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [beatId, employeeId, actorId, actorKind, action, String(beatName || "").slice(0, 150), toText(before), toText(after)],
    );
  } catch (e) {
    console.error("BEAT ACTIVITY LOG ERROR:", e.message);
  }
};

// ------------------------------------------------------------------ read
const parse = (s) => {
  if (s === null || s === undefined || s === "") return null;
  try {
    return JSON.parse(s);
  } catch (e) {
    return null;
  }
};

const ymd = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);

// employeeIds null = every employee (Admin / Super Admin)
const list = async ({ employeeIds, employeeId = null, action = null, from = null, to = null, search = "", limit = 20, offset = 0 }) => {
  const where = [];
  const params = [];
  if (Array.isArray(employeeIds)) {
    if (!employeeIds.length) return { rows: [], total: 0 };
    where.push("l.employee_id IN (?)");
    params.push(employeeIds);
  }
  if (employeeId) {
    where.push("l.employee_id = ?");
    params.push(employeeId);
  }
  if (action && ACTIONS.includes(action)) {
    where.push("l.action = ?");
    params.push(action);
  }
  if (ymd(from)) {
    where.push("l.created_at >= ?");
    params.push(`${ymd(from)} 00:00:00`);
  }
  if (ymd(to)) {
    where.push("l.created_at <= ?");
    params.push(`${ymd(to)} 23:59:59`);
  }
  if (search) {
    where.push("(l.beat_name LIKE ? OR e.name LIKE ?)");
    params.push(`%${search}%`, `%${search}%`);
  }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const [[cnt]] = await db.query(
    `SELECT COUNT(*) AS n FROM beat_activity_log l LEFT JOIN users e ON e.id = l.employee_id ${w}`,
    params,
  );
  const [rows] = await db.query(
    `SELECT l.id, l.beat_id, l.employee_id, e.name AS employee_name, l.actor_id, a.name AS actor_name,
            l.actor_kind, l.action, l.beat_name, l.summary_before, l.summary_after, l.created_at,
            b.is_active AS beat_is_active
     FROM beat_activity_log l
     LEFT JOIN users e ON e.id = l.employee_id
     LEFT JOIN users a ON a.id = l.actor_id
     LEFT JOIN beats b ON b.id = l.beat_id
     ${w}
     ORDER BY l.created_at DESC, l.id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );
  return {
    total: Number(cnt.n) || 0,
    rows: rows.map((r) => ({
      id: Number(r.id),
      beat_id: Number(r.beat_id),
      employee_id: Number(r.employee_id),
      employee_name: r.employee_name || "",
      actor_id: Number(r.actor_id),
      actor_name: r.actor_name || "",
      actor_kind: r.actor_kind,
      action: r.action,
      beat_name: r.beat_name || "",
      before: parse(r.summary_before),
      after: parse(r.summary_after),
      created_at: r.created_at,
      beat_is_active: r.beat_is_active === null || r.beat_is_active === undefined ? null : Number(r.beat_is_active) === 1,
    })),
  };
};

// counts per action for the dashboard tiles (same filters as list, without paging)
const countsByAction = async ({ employeeIds, from = null, to = null }) => {
  const where = [];
  const params = [];
  if (Array.isArray(employeeIds)) {
    if (!employeeIds.length) return { CREATED: 0, EDITED: 0, DEACTIVATED: 0, ACTIVATED: 0 };
    where.push("employee_id IN (?)");
    params.push(employeeIds);
  }
  if (ymd(from)) {
    where.push("created_at >= ?");
    params.push(`${ymd(from)} 00:00:00`);
  }
  if (ymd(to)) {
    where.push("created_at <= ?");
    params.push(`${ymd(to)} 23:59:59`);
  }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const [rows] = await db.query(`SELECT action, COUNT(*) AS n FROM beat_activity_log ${w} GROUP BY action`, params);
  const out = { CREATED: 0, EDITED: 0, DEACTIVATED: 0, ACTIVATED: 0 };
  for (const r of rows) out[r.action] = Number(r.n) || 0;
  return out;
};

module.exports = {
  ACTIONS,
  hasActivityLog,
  getUplineIds,
  getAdminIds,
  recipientsFor,
  getUserName,
  record,
  list,
  countsByAction,
};

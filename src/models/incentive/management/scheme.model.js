// models/incentive/management/scheme.model.js — NEW (Incentive Management, Dec 2026)
// SQL for Incentive Management schemes (rows of incentive_schemes with scheme_kind = 'V2'), their versions,
// target-type / crop / product mappings, assignments, and typed scheme targets with history.
// `conn` = a pool or a transaction connection. Locking reads use SELECT ... FOR UPDATE.

const SCHEME_SELECT = `
  SELECT s.id, s.scheme_code, s.scheme_kind, s.name, s.description, s.category, s.scheme_type, s.priority, s.frequency,
         s.reward_type, s.currency, s.combination_rule, s.max_combined, s.max_per_employee, s.is_seasonal, s.season_label,
         s.copied_from_scheme_id, s.measure, s.period_type,
         DATE_FORMAT(s.valid_from, '%Y-%m-%d') AS valid_from, DATE_FORMAT(s.valid_to, '%Y-%m-%d') AS valid_to,
         s.status, s.current_version, s.draft_version, s.row_version, s.created_by, cu.name AS created_by_name,
         s.activated_at, s.published_at, s.closed_at, s.archived_at, s.created_at, s.updated_at
    FROM incentive_schemes s
    LEFT JOIN users cu ON cu.id = s.created_by`;

const num = (v) => (v === null || v === undefined ? null : Number(v));
const parseScheme = (r) => (r ? {
  ...r, id: Number(r.id), priority: num(r.priority), max_combined: num(r.max_combined), max_per_employee: num(r.max_per_employee),
  is_seasonal: Number(r.is_seasonal) === 1, current_version: Number(r.current_version), draft_version: num(r.draft_version), row_version: Number(r.row_version),
} : null);

const getScheme = async (conn, id, { lock = false } = {}) => {
  if (lock) await conn.query("SELECT id FROM incentive_schemes WHERE id = ? FOR UPDATE", [id]);
  const [rows] = await conn.query(`${SCHEME_SELECT} WHERE s.id = ?`, [id]);
  return parseScheme(rows[0]);
};
const getSchemeByCode = async (conn, code) => {
  const [rows] = await conn.query(`${SCHEME_SELECT} WHERE s.scheme_code = ?`, [code]);
  return parseScheme(rows[0]);
};

// every scheme (Batch 1 and Incentive Management) for the Incentive Management screens; archived ones included only on request
const listSchemes = async (conn, { status = null, category = null, search = null, kind = null } = {}) => {
  const where = [];
  const params = [];
  if (status) { where.push("s.status = ?"); params.push(status); }
  if (category) { where.push("s.category = ?"); params.push(category); }
  if (kind) { where.push("s.scheme_kind = ?"); params.push(kind); }
  if (search) { where.push("(s.name LIKE ? OR s.scheme_code LIKE ? OR s.description LIKE ?)"); params.push(`%${search}%`, `%${search}%`, `%${search}%`); }
  const [rows] = await conn.query(`${SCHEME_SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY s.id DESC LIMIT 1000`, params);
  return rows.map(parseScheme);
};

const insertScheme = async (conn, s) => {
  const [r] = await conn.query(
    `INSERT INTO incentive_schemes
       (scheme_kind, name, description, category, scheme_type, priority, frequency, reward_type, currency, combination_rule,
        max_combined, max_per_employee, is_seasonal, season_label, copied_from_scheme_id, measure, period_type,
        achievement_scope, valid_from, valid_to, status, current_version, created_by)
     VALUES ('V2', ?, ?, ?, ?, ?, ?, ?, 'INR', ?, ?, ?, ?, ?, ?, 'V2', ?, 'SELF', ?, ?, 'DRAFT', 1, ?)`,
    [s.name, s.description, s.category, s.scheme_type, s.priority, s.frequency, s.reward_type, s.combination_rule,
      s.max_combined, s.max_per_employee, s.is_seasonal ? 1 : 0, s.season_label, s.copied_from_scheme_id || null,
      s.period_type, s.valid_from, s.valid_to, s.created_by]
  );
  const id = r.insertId;
  await conn.query("UPDATE incentive_schemes SET scheme_code = ? WHERE id = ?", [`INC-${String(id).padStart(5, "0")}`, id]);
  return id;
};

// guarded by row_version; returns affected rows (0 = changed by someone else)
const updateScheme = async (conn, id, fields, actorId, rowVersion) => {
  const keys = Object.keys(fields);
  if (!keys.length) return 1;
  const [r] = await conn.query(
    `UPDATE incentive_schemes SET ${[...keys.map((k) => `${k} = ?`), "updated_by = ?", "row_version = row_version + 1"].join(", ")}
      WHERE id = ? AND row_version = ?`,
    [...keys.map((k) => fields[k]), actorId, id, rowVersion]
  );
  return r.affectedRows;
};

// ---- versions ------------------------------------------------------------------------------
const insertVersion = async (conn, v) => {
  await conn.query(
    `INSERT INTO incentive_scheme_versions (scheme_id, version, method, method_v2, version_status, target_source, config_json, formula_version, note, created_by)
     VALUES (?, ?, 'V2', ?, ?, 'V2', ?, ?, ?, ?)`,
    [v.scheme_id, v.version, v.method_v2, v.version_status, JSON.stringify(v.config), v.formula_version, v.note || null, v.created_by]
  );
};
// the service calls this only for a DRAFT scheme's version 1 or a scheme's draft version
const replaceVersionRules = async (conn, v) => {
  await conn.query(
    `UPDATE incentive_scheme_versions SET method_v2 = ?, config_json = ?, formula_version = ?, note = ?
      WHERE scheme_id = ? AND version = ?`,
    [v.method_v2, JSON.stringify(v.config), v.formula_version, v.note || null, v.scheme_id, v.version]
  );
};
const setVersionStatus = async (conn, schemeId, version, status) => {
  await conn.query("UPDATE incentive_scheme_versions SET version_status = ? WHERE scheme_id = ? AND version = ?", [status, schemeId, version]);
};
const getVersion = async (conn, schemeId, version) => {
  const [rows] = await conn.query(
    `SELECT scheme_id, version, method, method_v2, version_status, target_source, config_json, formula_version, note, created_by, created_at
       FROM incentive_scheme_versions WHERE scheme_id = ? AND version = ?`,
    [schemeId, version]
  );
  return rows[0] ? { ...rows[0], version: Number(rows[0].version), config: JSON.parse(rows[0].config_json), config_json: undefined } : null;
};
const listVersions = async (conn, schemeId) => {
  const [rows] = await conn.query(
    `SELECT v.version, v.method, v.method_v2, v.version_status, v.note, v.created_by, u.name AS created_by_name, v.created_at
       FROM incentive_scheme_versions v LEFT JOIN users u ON u.id = v.created_by
      WHERE v.scheme_id = ? ORDER BY v.version DESC LIMIT 10`,
    [schemeId]
  );
  return rows.map((r) => ({ ...r, version: Number(r.version) }));
};

// ---- mappings (per version) ------------------------------------------------------------------
const replaceMappings = async (conn, schemeId, version, { targetTypes = [], weights = {}, cropIds = [], itemIds = [] }) => {
  await conn.query("DELETE FROM incentive_scheme_target_types WHERE scheme_id = ? AND version = ?", [schemeId, version]);
  await conn.query("DELETE FROM incentive_scheme_crops WHERE scheme_id = ? AND version = ?", [schemeId, version]);
  await conn.query("DELETE FROM incentive_scheme_products WHERE scheme_id = ? AND version = ?", [schemeId, version]);
  if (targetTypes.length) {
    await conn.query("INSERT INTO incentive_scheme_target_types (scheme_id, version, target_type, weight) VALUES ?",
      [targetTypes.map((t) => [schemeId, version, t, weights[t] === undefined ? null : weights[t]])]);
  }
  if (cropIds.length) await conn.query("INSERT INTO incentive_scheme_crops (scheme_id, version, crop_id) VALUES ?", [cropIds.map((c) => [schemeId, version, c])]);
  if (itemIds.length) await conn.query("INSERT INTO incentive_scheme_products (scheme_id, version, stock_item_id) VALUES ?", [itemIds.map((i) => [schemeId, version, i])]);
};
const getMappings = async (conn, schemeId, version) => {
  const [[tts], [crops], [products]] = await Promise.all([
    conn.query("SELECT target_type, weight FROM incentive_scheme_target_types WHERE scheme_id = ? AND version = ? ORDER BY id", [schemeId, version]),
    conn.query(
      `SELECT m.crop_id, c.crop_name FROM incentive_scheme_crops m LEFT JOIN crops c ON c.id = m.crop_id
        WHERE m.scheme_id = ? AND m.version = ? ORDER BY m.id`, [schemeId, version]),
    conn.query(
      `SELECT m.stock_item_id, st.item_name, sg.name AS group_name
         FROM incentive_scheme_products m
         LEFT JOIN stock_items st ON st.id = m.stock_item_id
         LEFT JOIN stock_groups sg ON sg.id = st.stock_group_id
        WHERE m.scheme_id = ? AND m.version = ? ORDER BY m.id`, [schemeId, version]),
  ]);
  return {
    targetTypes: tts.map((r) => ({ code: r.target_type, weight: num(r.weight) })),
    crops: crops.map((r) => ({ id: Number(r.crop_id), name: r.crop_name || `Crop ${r.crop_id}` })),
    products: products.map((r) => ({ id: Number(r.stock_item_id), name: r.item_name || `Item ${r.stock_item_id}`, group: r.group_name || "" })),
  };
};
// ids that exist in the masters (validation; returns the missing ones)
const missingIds = async (conn, table, ids) => {
  if (!ids.length) return [];
  const [rows] = await conn.query(`SELECT id FROM ${table} WHERE id IN (?)`, [ids]);
  const found = new Set(rows.map((r) => Number(r.id)));
  return ids.filter((i) => !found.has(Number(i)));
};

// ---- assignments ----------------------------------------------------------------------------
const ASSIGN_SELECT = `
  SELECT a.id, a.scheme_id, s.scheme_code, s.name AS scheme_name, a.employee_id, u.name AS employee_name,
         jr.name AS desig, u.department_id, u.job_role_id, u.headquarter AS hq,
         DATE_FORMAT(a.effective_from, '%Y-%m-%d') AS effective_from, DATE_FORMAT(a.effective_to, '%Y-%m-%d') AS effective_to,
         a.status, a.assigned_by, ab.name AS assigned_by_name, a.assigned_at, a.removed_by, a.removed_at
    FROM incentive_assignments a
    INNER JOIN incentive_schemes s ON s.id = a.scheme_id
    INNER JOIN users u ON u.id = a.employee_id
    LEFT JOIN job_roles jr ON jr.id = u.job_role_id
    LEFT JOIN users ab ON ab.id = a.assigned_by`;
const listAssignments = async (conn, { schemeId = null, employeeId = null, status = null, employeeIds = null } = {}) => {
  const where = [];
  const params = [];
  if (schemeId) { where.push("a.scheme_id = ?"); params.push(schemeId); }
  if (employeeId) { where.push("a.employee_id = ?"); params.push(employeeId); }
  if (status) { where.push("a.status = ?"); params.push(status); }
  if (employeeIds) { if (!employeeIds.length) return []; where.push("a.employee_id IN (?)"); params.push(employeeIds); }
  const [rows] = await conn.query(`${ASSIGN_SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY a.status, u.name, a.id`, params);
  return rows;
};
const getAssignment = async (conn, id, { lock = false } = {}) => {
  if (lock) await conn.query("SELECT id FROM incentive_assignments WHERE id = ? FOR UPDATE", [id]);
  const [rows] = await conn.query(`${ASSIGN_SELECT} WHERE a.id = ?`, [id]);
  return rows[0] || null;
};
const activeAssignment = async (conn, schemeId, employeeId) => {
  const [rows] = await conn.query("SELECT id FROM incentive_assignments WHERE scheme_id = ? AND employee_id = ? AND status = 'ACTIVE' FOR UPDATE", [schemeId, employeeId]);
  return rows[0] || null;
};
const insertAssignment = async (conn, a) => {
  const [r] = await conn.query(
    "INSERT INTO incentive_assignments (scheme_id, employee_id, effective_from, effective_to, status, assigned_by) VALUES (?, ?, ?, ?, 'ACTIVE', ?)",
    [a.scheme_id, a.employee_id, a.effective_from, a.effective_to, a.assigned_by]
  );
  return r.insertId;
};
const removeAssignment = async (conn, id, actorId) => {
  const [r] = await conn.query("UPDATE incentive_assignments SET status = 'REMOVED', removed_by = ?, removed_at = NOW() WHERE id = ? AND status = 'ACTIVE'", [actorId, id]);
  return r.affectedRows;
};
// active employees assigned for (part of) a period — the Incentive Management engine's employee list
const assignedEmployees = async (conn, schemeId, start, end) => {
  const [rows] = await conn.query(
    `SELECT DISTINCT u.id, u.name, u.job_role_id, jr.name AS job_role_name, u.reporting_under
       FROM incentive_assignments a
       INNER JOIN users u ON u.id = a.employee_id
       LEFT JOIN job_roles jr ON jr.id = u.job_role_id
      WHERE a.scheme_id = ? AND a.status = 'ACTIVE' AND u.is_active = 1
        AND a.effective_from <= ? AND (a.effective_to IS NULL OR a.effective_to >= ?)
      ORDER BY u.name`,
    [schemeId, end, start]
  );
  return rows;
};
const countActiveAssignments = async (conn, schemeIds) => {
  if (!schemeIds.length) return {};
  const [rows] = await conn.query("SELECT scheme_id, COUNT(*) AS n FROM incentive_assignments WHERE status = 'ACTIVE' AND scheme_id IN (?) GROUP BY scheme_id", [schemeIds]);
  return Object.fromEntries(rows.map((r) => [Number(r.scheme_id), Number(r.n)]));
};

// ---- typed scheme targets + history (decision 31 / 43) --------------------------------------
const TARGET_SELECT = `
  SELECT t.id, t.scheme_id, s.scheme_code, s.name AS scheme_name, t.employee_id, u.name AS employee_name, t.target_type,
         DATE_FORMAT(t.period_start, '%Y-%m-%d') AS period_start, DATE_FORMAT(t.period_end, '%Y-%m-%d') AS period_end,
         t.target_value, t.unit, t.created_by, t.updated_by, uu.name AS updated_by_name, t.created_at, t.updated_at
    FROM incentive_scheme_targets t
    INNER JOIN incentive_schemes s ON s.id = t.scheme_id
    INNER JOIN users u ON u.id = t.employee_id
    LEFT JOIN users uu ON uu.id = COALESCE(t.updated_by, t.created_by)`;
const parseTarget = (r) => (r ? { ...r, id: Number(r.id), target_value: Number(r.target_value) } : null);
const listTargets = async (conn, { schemeId = null, employeeId = null, start = null, end = null, typed = true } = {}) => {
  const where = [];
  const params = [];
  if (typed) where.push("t.target_type <> ''");
  if (schemeId) { where.push("t.scheme_id = ?"); params.push(schemeId); }
  if (employeeId) { where.push("t.employee_id = ?"); params.push(employeeId); }
  if (start) { where.push("t.period_end >= ?"); params.push(start); }
  if (end) { where.push("t.period_start <= ?"); params.push(end); }
  const [rows] = await conn.query(`${TARGET_SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY t.period_start DESC, u.name, t.target_type`, params);
  return rows.map(parseTarget);
};
const getTarget = async (conn, id, { lock = false } = {}) => {
  if (lock) await conn.query("SELECT id FROM incentive_scheme_targets WHERE id = ? FOR UPDATE", [id]);
  const [rows] = await conn.query(`${TARGET_SELECT} WHERE t.id = ?`, [id]);
  return parseTarget(rows[0]);
};
const findTarget = async (conn, { schemeId, employeeId, targetType, start, end }) => {
  const [rows] = await conn.query(
    `SELECT id, target_value FROM incentive_scheme_targets
      WHERE scheme_id = ? AND employee_id = ? AND target_type = ? AND period_start = ? AND period_end = ? FOR UPDATE`,
    [schemeId, employeeId, targetType, start, end]
  );
  return rows[0] ? { id: Number(rows[0].id), target_value: Number(rows[0].target_value) } : null;
};
// the engine's read (no lock): one typed target for exactly the period
const typedTarget = async (conn, { schemeId, employeeId, targetType, start, end }) => {
  const [rows] = await conn.query(
    `SELECT id, target_value FROM incentive_scheme_targets
      WHERE scheme_id = ? AND employee_id = ? AND target_type = ? AND period_start = ? AND period_end = ?`,
    [schemeId, employeeId, targetType, start, end]
  );
  return rows[0] ? { id: Number(rows[0].id), target_value: Number(rows[0].target_value) } : null;
};
const insertTarget = async (conn, t) => {
  const [r] = await conn.query(
    `INSERT INTO incentive_scheme_targets (scheme_id, employee_id, target_type, period_start, period_end, target_value, unit, created_by, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [t.scheme_id, t.employee_id, t.target_type, t.period_start, t.period_end, t.target_value, t.unit, t.actor_id, t.actor_id]
  );
  return r.insertId;
};
const updateTargetValue = async (conn, id, value, actorId) => {
  const [r] = await conn.query("UPDATE incentive_scheme_targets SET target_value = ?, updated_by = ? WHERE id = ?", [value, actorId, id]);
  return r.affectedRows;
};
const deleteTarget = async (conn, id) => {
  const [r] = await conn.query("DELETE FROM incentive_scheme_targets WHERE id = ?", [id]);
  return r.affectedRows;
};
const insertTargetHistory = async (conn, h) => {
  await conn.query(
    `INSERT INTO incentive_scheme_target_history
       (target_id, action, scheme_id, employee_id, target_type, period_start, period_end, old_value, new_value, unit, reason, changed_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [h.target_id, h.action, h.scheme_id, h.employee_id, h.target_type || "", h.period_start, h.period_end,
      h.old_value === undefined ? null : h.old_value, h.new_value === undefined ? null : h.new_value, h.unit || null,
      h.reason ? String(h.reason).slice(0, 255) : null, h.changed_by]
  );
};
const listTargetHistory = async (conn, { targetId = null, schemeId = null, employeeId = null } = {}) => {
  const where = [];
  const params = [];
  if (targetId) { where.push("h.target_id = ?"); params.push(targetId); }
  if (schemeId) { where.push("h.scheme_id = ?"); params.push(schemeId); }
  if (employeeId) { where.push("h.employee_id = ?"); params.push(employeeId); }
  const [rows] = await conn.query(
    `SELECT h.id, h.target_id, h.action, h.scheme_id, h.employee_id, u.name AS employee_name, h.target_type,
            DATE_FORMAT(h.period_start, '%Y-%m-%d') AS period_start, DATE_FORMAT(h.period_end, '%Y-%m-%d') AS period_end,
            h.old_value, h.new_value, h.unit, h.reason, h.changed_by, cb.name AS changed_by_name, h.changed_at
       FROM incentive_scheme_target_history h
       LEFT JOIN users u ON u.id = h.employee_id
       LEFT JOIN users cb ON cb.id = h.changed_by
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY h.id DESC LIMIT 500`,
    params
  );
  return rows.map((r) => ({ ...r, old_value: num(r.old_value), new_value: num(r.new_value) }));
};

module.exports = {
  getScheme, getSchemeByCode, listSchemes, insertScheme, updateScheme, insertVersion, replaceVersionRules, setVersionStatus,
  getVersion, listVersions, replaceMappings, getMappings, missingIds, listAssignments, getAssignment, activeAssignment,
  insertAssignment, removeAssignment, assignedEmployees, countActiveAssignments, listTargets, getTarget, findTarget,
  typedTarget, insertTarget, updateTargetValue, deleteTarget, insertTargetHistory, listTargetHistory,
};

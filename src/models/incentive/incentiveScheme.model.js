// models/incentive/incentiveScheme.model.js — NEW (Incentive Management, Release 1, Dec 2026)
// SQL for incentive_schemes, incentive_scheme_versions, incentive_scheme_eligibility and
// incentive_scheme_periods. `conn` = a pool or a transaction connection.

const SCHEME_SELECT = `
  SELECT s.id, s.scheme_code, s.scheme_kind, s.name, s.description, s.measure, s.period_type, s.achievement_scope,
         DATE_FORMAT(s.valid_from, '%Y-%m-%d') AS valid_from, DATE_FORMAT(s.valid_to, '%Y-%m-%d') AS valid_to,
         s.status, s.current_version, s.row_version,
         s.created_by, cu.name AS created_by_name, s.updated_by, uu.name AS updated_by_name,
         s.activated_by, s.activated_at, s.closed_by, s.closed_at, s.created_at, s.updated_at,
         v.method, v.target_source, v.config_json, v.formula_version
    FROM incentive_schemes s
    LEFT JOIN incentive_scheme_versions v ON v.scheme_id = s.id AND v.version = s.current_version
    LEFT JOIN users cu ON cu.id = s.created_by
    LEFT JOIN users uu ON uu.id = s.updated_by`;

const parse = (r) => (r ? { ...r, config: r.config_json ? JSON.parse(r.config_json) : null, config_json: undefined } : null);

const getScheme = async (conn, id, { lock = false } = {}) => {
  if (lock) await conn.query("SELECT id FROM incentive_schemes WHERE id = ? FOR UPDATE", [id]);
  const [rows] = await conn.query(`${SCHEME_SELECT} WHERE s.id = ?`, [id]);
  return parse(rows[0]);
};

const listSchemes = async (conn, { status, measure, search, includeArchived, limit, offset }) => {
  const where = ["s.scheme_kind = 'V1'"]; // NEW (Incentive Management): the Batch 2 scheme list shows only Batch 1 schemes
  const params = [];
  if (status) { where.push("s.status = ?"); params.push(status); } else if (!includeArchived) where.push("s.status <> 'ARCHIVED'");
  if (measure) { where.push("s.measure = ?"); params.push(measure); }
  if (search) { where.push("(s.name LIKE ? OR s.scheme_code LIKE ?)"); params.push(`%${search}%`, `%${search}%`); }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const [rows] = await conn.query(`${SCHEME_SELECT} ${w} ORDER BY s.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  const [[{ total }]] = await conn.query(`SELECT COUNT(*) AS total FROM incentive_schemes s ${w}`, params);
  return { rows: rows.map(parse), total: Number(total) };
};

const insertScheme = async (conn, s) => {
  const [r] = await conn.query(
    `INSERT INTO incentive_schemes (name, description, measure, period_type, achievement_scope, valid_from, valid_to, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [s.name, s.description, s.measure, s.period_type, s.achievement_scope, s.valid_from, s.valid_to, s.created_by]
  );
  const id = r.insertId;
  await conn.query("UPDATE incentive_schemes SET scheme_code = ? WHERE id = ?", [`INC-${String(id).padStart(5, "0")}`, id]);
  return id;
};

// fields editable on a scheme (which ones are allowed in which status is decided by the service)
const updateScheme = async (conn, id, fields, actorId, rowVersion) => {
  const keys = Object.keys(fields);
  const sets = keys.map((k) => `${k} = ?`);
  const [r] = await conn.query(
    `UPDATE incentive_schemes SET ${[...sets, "updated_by = ?", "row_version = row_version + 1"].join(", ")}
      WHERE id = ? AND row_version = ?`,
    [...keys.map((k) => fields[k]), actorId, id, rowVersion]
  );
  return r.affectedRows;
};

const insertVersion = async (conn, v) => {
  await conn.query(
    `INSERT INTO incentive_scheme_versions (scheme_id, version, method, target_source, config_json, formula_version, note, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [v.scheme_id, v.version, v.method, v.target_source, JSON.stringify(v.config), v.formula_version, v.note || null, v.created_by]
  );
};

// replaces the rules of version 1 while the scheme is still a draft
const replaceDraftVersion = async (conn, v) => {
  await conn.query(
    `UPDATE incentive_scheme_versions SET method = ?, target_source = ?, config_json = ?, formula_version = ?, note = ?
      WHERE scheme_id = ? AND version = ?`,
    [v.method, v.target_source, JSON.stringify(v.config), v.formula_version, v.note || null, v.scheme_id, v.version]
  );
};

const getVersion = async (conn, schemeId, version) => {
  const [rows] = await conn.query(
    `SELECT scheme_id, version, method, target_source, config_json, formula_version, note, created_by, created_at
       FROM incentive_scheme_versions WHERE scheme_id = ? AND version = ?`,
    [schemeId, version]
  );
  return rows[0] ? { ...rows[0], config: JSON.parse(rows[0].config_json), config_json: undefined } : null;
};

const listVersions = async (conn, schemeId) => {
  const [rows] = await conn.query(
    `SELECT v.version, v.method, v.target_source, v.formula_version, v.note, v.created_by, u.name AS created_by_name, v.created_at
       FROM incentive_scheme_versions v LEFT JOIN users u ON u.id = v.created_by
      WHERE v.scheme_id = ? ORDER BY v.version DESC`,
    [schemeId]
  );
  return rows;
};

// ---- eligibility -----------------------------------------------------------------------
const getEligibility = async (conn, schemeId) => {
  const [rows] = await conn.query(
    `SELECT e.id, e.rule_type, e.ref_id, e.is_exclude,
            CASE e.rule_type WHEN 'DEPARTMENT' THEN d.name WHEN 'JOB_ROLE' THEN jr.name ELSE u.name END AS ref_name
       FROM incentive_scheme_eligibility e
       LEFT JOIN department d ON e.rule_type = 'DEPARTMENT' AND d.id = e.ref_id
       LEFT JOIN job_roles jr ON e.rule_type = 'JOB_ROLE' AND jr.id = e.ref_id
       LEFT JOIN users u ON e.rule_type = 'USER' AND u.id = e.ref_id
      WHERE e.scheme_id = ?
      ORDER BY e.is_exclude, e.rule_type, ref_name`,
    [schemeId]
  );
  return rows.map((r) => ({ ...r, is_exclude: Number(r.is_exclude) === 1 }));
};

// the CALLER deletes nothing else: eligibility rules are configuration, replaced as a set
// (every change is written to incentive_audit_logs with the old and new set)
const replaceEligibility = async (conn, schemeId, rules, actorId) => {
  await conn.query("DELETE FROM incentive_scheme_eligibility WHERE scheme_id = ?", [schemeId]);
  if (!rules.length) return;
  await conn.query(
    `INSERT INTO incentive_scheme_eligibility (scheme_id, rule_type, ref_id, is_exclude, created_by) VALUES ?`,
    [rules.map((r) => [schemeId, r.rule_type, r.ref_id, r.is_exclude ? 1 : 0, actorId])]
  );
};

// do the referenced department / job role / user ids exist? returns the missing ones
const missingRefs = async (conn, rules) => {
  const by = { DEPARTMENT: "department", JOB_ROLE: "job_roles", USER: "users" };
  const missing = [];
  for (const type of Object.keys(by)) {
    const ids = [...new Set(rules.filter((r) => r.rule_type === type).map((r) => r.ref_id))];
    if (!ids.length) continue;
    const [rows] = await conn.query(`SELECT id FROM ${by[type]} WHERE id IN (?)`, [ids]);
    const found = new Set(rows.map((r) => Number(r.id)));
    ids.filter((i) => !found.has(i)).forEach((i) => missing.push(`${type} ${i}`));
  }
  return missing;
};

// active employees the rules select: (department OR job role OR user) minus excluded users
const eligibleEmployees = async (conn, schemeId) => {
  const rules = await getEligibility(conn, schemeId);
  const inc = rules.filter((r) => !r.is_exclude);
  const exc = rules.filter((r) => r.is_exclude && r.rule_type === "USER").map((r) => r.ref_id);
  if (!inc.length) return [];
  const ors = [];
  const params = [];
  const ids = (t) => inc.filter((r) => r.rule_type === t).map((r) => r.ref_id);
  if (ids("DEPARTMENT").length) { ors.push("u.department_id IN (?)"); params.push(ids("DEPARTMENT")); }
  if (ids("JOB_ROLE").length) { ors.push("u.job_role_id IN (?)"); params.push(ids("JOB_ROLE")); }
  if (ids("USER").length) { ors.push("u.id IN (?)"); params.push(ids("USER")); }
  let sql = `SELECT u.id, u.name, u.department_id, u.job_role_id, jr.name AS job_role_name, u.reporting_under
               FROM users u LEFT JOIN job_roles jr ON jr.id = u.job_role_id
              WHERE u.is_active = 1 AND (${ors.join(" OR ")})`;
  if (exc.length) { sql += " AND u.id NOT IN (?)"; params.push(exc); }
  const [rows] = await conn.query(`${sql} ORDER BY u.name`, params);
  return rows;
};

// ---- crop-season / custom periods ------------------------------------------------------
const listPeriodRows = async (conn, schemeId) => {
  const [rows] = await conn.query(
    `SELECT id, label, DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date, DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date, created_at
       FROM incentive_scheme_periods WHERE scheme_id = ? ORDER BY start_date DESC`,
    [schemeId]
  );
  return rows;
};
const insertPeriodRow = async (conn, { schemeId, label, start, end, actorId }) => {
  const [r] = await conn.query(
    `INSERT INTO incentive_scheme_periods (scheme_id, label, start_date, end_date, created_by) VALUES (?, ?, ?, ?, ?)`,
    [schemeId, label, start, end, actorId]
  );
  return r.insertId;
};
const deletePeriodRow = async (conn, schemeId, periodId) => {
  const [r] = await conn.query("DELETE FROM incentive_scheme_periods WHERE id = ? AND scheme_id = ?", [periodId, schemeId]);
  return r.affectedRows;
};

const countCalculations = async (conn, schemeId, { start = null, end = null } = {}) => {
  const params = [schemeId];
  let sql = "SELECT COUNT(*) AS n FROM incentive_calculations WHERE scheme_id = ?";
  if (start) { sql += " AND period_start = ? AND period_end = ?"; params.push(start, end); }
  const [[{ n }]] = await conn.query(sql, params);
  return Number(n);
};

module.exports = {
  getScheme, listSchemes, insertScheme, updateScheme, insertVersion, replaceDraftVersion, getVersion, listVersions,
  getEligibility, replaceEligibility, missingRefs, eligibleEmployees,
  listPeriodRows, insertPeriodRow, deletePeriodRow, countCalculations,
};

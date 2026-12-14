// models/incentive/incentiveCalculation.model.js — NEW (Incentive Management, Release 1, Dec 2026)
// SQL for incentive_calculations, incentive_calc_sources, incentive_calc_snapshots and
// incentive_calc_runs. Locked rows (in approval, approved, paid) are never updated by a
// calculation run: the service checks the status under a row lock before calling updateCalc.

const CALC_SELECT = `
  SELECT c.id, c.scheme_id, s.scheme_code, s.name AS scheme_name, c.scheme_version, c.employee_id,
         u.name AS employee_name, jr.name AS employee_job_role, u.reporting_under,
         DATE_FORMAT(c.period_start, '%Y-%m-%d') AS period_start, DATE_FORMAT(c.period_end, '%Y-%m-%d') AS period_end,
         c.period_label, c.measure, c.method, c.target_source, c.target_value, c.achieved_value, c.achievement_pct,
         c.gross_amount, c.cap_applied, c.final_amount, c.status, c.approval_round, c.current_step, c.chain_json,
         c.threshold_exception, c.formula_json, c.last_run_id, c.calculated_by, c.calculated_at,
         c.submitted_by, c.submitted_at, c.approved_by, c.locked_at, c.row_version, c.created_at, c.updated_at,
         c.target_type, c.slab_label, c.detail, c.reward_desc, c.combination_amount, c.combination_applied,
         c.adjustment_amount, c.over_budget, c.dispute_open, c.status_before_dispute
    FROM incentive_calculations c
    INNER JOIN incentive_schemes s ON s.id = c.scheme_id
    INNER JOIN users u ON u.id = c.employee_id
    LEFT JOIN job_roles jr ON jr.id = u.job_role_id`;

const num = (v) => (v === null || v === undefined ? null : Number(v));
const parse = (r) => (r ? {
  ...r,
  target_value: num(r.target_value), achieved_value: num(r.achieved_value), achievement_pct: num(r.achievement_pct),
  gross_amount: num(r.gross_amount), final_amount: num(r.final_amount),
  cap_applied: Number(r.cap_applied) === 1, threshold_exception: Number(r.threshold_exception) === 1,
  // NEW (Incentive Management) columns from INC3 (defaults 0 for Batch 1 rows)
  combination_amount: num(r.combination_amount) || 0, adjustment_amount: num(r.adjustment_amount) || 0,
  over_budget: Number(r.over_budget) === 1, dispute_open: Number(r.dispute_open) === 1,
  chain: r.chain_json ? JSON.parse(r.chain_json) : [], chain_json: undefined,
  formula: r.formula_json ? JSON.parse(r.formula_json) : null, formula_json: undefined,
} : null);

const getCalc = async (conn, id, { lock = false } = {}) => {
  if (lock) await conn.query("SELECT id FROM incentive_calculations WHERE id = ? FOR UPDATE", [id]);
  const [rows] = await conn.query(`${CALC_SELECT} WHERE c.id = ?`, [id]);
  return parse(rows[0]);
};

const findCalcForUpdate = async (conn, { schemeId, employeeId, start, end }) => {
  const [rows] = await conn.query(
    `SELECT id, status, row_version FROM incentive_calculations
      WHERE scheme_id = ? AND employee_id = ? AND period_start = ? AND period_end = ? FOR UPDATE`,
    [schemeId, employeeId, start, end]
  );
  return rows[0] || null;
};

const insertCalc = async (conn, c) => {
  const [r] = await conn.query(
    `INSERT INTO incentive_calculations
       (scheme_id, scheme_version, employee_id, period_start, period_end, period_label, measure, method, target_source,
        target_value, achieved_value, achievement_pct, gross_amount, cap_applied, final_amount, status, formula_json,
        last_run_id, calculated_by, calculated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CALCULATED', ?, ?, ?, NOW())`,
    [c.scheme_id, c.scheme_version, c.employee_id, c.period_start, c.period_end, c.period_label, c.measure, c.method,
      c.target_source, c.target_value, c.achieved_value, c.achievement_pct, c.gross_amount, c.cap_applied ? 1 : 0,
      c.final_amount, JSON.stringify(c.formula), c.last_run_id, c.calculated_by]
  );
  return r.insertId;
};

// recalculation of a CALCULATED / REJECTED row (status goes back to CALCULATED, approval state cleared)
const updateCalc = async (conn, id, c, rowVersion) => {
  const [r] = await conn.query(
    `UPDATE incentive_calculations
        SET scheme_version = ?, period_label = ?, measure = ?, method = ?, target_source = ?, target_value = ?,
            achieved_value = ?, achievement_pct = ?, gross_amount = ?, cap_applied = ?, final_amount = ?,
            status = 'CALCULATED', current_step = NULL, chain_json = NULL, threshold_exception = 0,
            formula_json = ?, last_run_id = ?, calculated_by = ?, calculated_at = NOW(),
            row_version = row_version + 1
      WHERE id = ? AND row_version = ? AND status IN ('CALCULATED','REJECTED')`,
    [c.scheme_version, c.period_label, c.measure, c.method, c.target_source, c.target_value, c.achieved_value,
      c.achievement_pct, c.gross_amount, c.cap_applied ? 1 : 0, c.final_amount, JSON.stringify(c.formula),
      c.last_run_id, c.calculated_by, id, rowVersion]
  );
  return r.affectedRows;
};

// approval state changes (status, step, chain, lock) — guarded by row_version
const setApprovalState = async (conn, id, fields, rowVersion) => {
  const keys = Object.keys(fields);
  const values = keys.map((k) => (k === "chain_json" && fields[k] !== null && typeof fields[k] !== "string" ? JSON.stringify(fields[k]) : fields[k]));
  const [r] = await conn.query(
    `UPDATE incentive_calculations SET ${keys.map((k) => `${k} = ?`).join(", ")}, row_version = row_version + 1
      WHERE id = ? AND row_version = ?`,
    [...values, id, rowVersion]
  );
  return r.affectedRows;
};

// sources of a provisional calculation are replaced on every recalculation (the snapshot of
// each version is kept in incentive_calc_snapshots); sources of locked rows are never touched
const replaceSources = async (conn, calculationId, rows) => {
  await conn.query("DELETE FROM incentive_calc_sources WHERE calculation_id = ?", [calculationId]);
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    await conn.query(
      `INSERT INTO incentive_calc_sources (calculation_id, source_type, source_id, source_date, employee_id, value, sign, note) VALUES ?`,
      [chunk.map((s) => [calculationId, s.source_type, s.source_id, s.source_date, s.employee_id, s.value, s.sign, s.note ? String(s.note).slice(0, 255) : null])]
    );
  }
};

const insertSnapshot = async (conn, { calculationId, runId, rowVersion, snapshot, actorId }) => {
  await conn.query(
    `INSERT INTO incentive_calc_snapshots (calculation_id, run_id, row_version, snapshot_json, created_by) VALUES (?, ?, ?, ?, ?)`,
    [calculationId, runId, rowVersion, JSON.stringify(snapshot), actorId]
  );
};

const listSources = async (conn, calculationId, { limit = 2000 } = {}) => {
  const [rows] = await conn.query(
    `SELECT source_type, source_id, DATE_FORMAT(source_date, '%Y-%m-%d') AS source_date, employee_id, value, sign, note
       FROM incentive_calc_sources WHERE calculation_id = ? ORDER BY source_date, id LIMIT ?`,
    [calculationId, limit]
  );
  return rows.map((r) => ({ ...r, value: Number(r.value), sign: Number(r.sign) }));
};

const listSnapshots = async (conn, calculationId) => {
  const [rows] = await conn.query(
    `SELECT sn.id, sn.run_id, sn.row_version, sn.snapshot_json, sn.created_by, u.name AS created_by_name, sn.created_at
       FROM incentive_calc_snapshots sn LEFT JOIN users u ON u.id = sn.created_by
      WHERE sn.calculation_id = ? ORDER BY sn.id DESC`,
    [calculationId]
  );
  return rows.map((r) => ({ ...r, snapshot: JSON.parse(r.snapshot_json), snapshot_json: undefined }));
};

/**
 * @param f      filters { schemeId, status, statuses[], employeeId, periodStart, periodEnd, search }
 * @param scope  { all: true } or { employeeIds: [...] } — decided by the service, never by the client
 */
const listCalcs = async (conn, f, scope, { limit = 50, offset = 0 } = {}) => {
  const where = [];
  const params = [];
  if (!scope.all) {
    if (!scope.employeeIds || !scope.employeeIds.length) return { rows: [], total: 0 };
    where.push("c.employee_id IN (?)"); params.push(scope.employeeIds);
  }
  if (scope.ids) { where.push("c.id IN (?)"); params.push(scope.ids.length ? scope.ids : [0]); }
  if (f.schemeId) { where.push("c.scheme_id = ?"); params.push(f.schemeId); }
  if (f.status) { where.push("c.status = ?"); params.push(f.status); }
  if (f.statuses && f.statuses.length) { where.push("c.status IN (?)"); params.push(f.statuses); }
  if (f.employeeId) { where.push("c.employee_id = ?"); params.push(f.employeeId); }
  if (f.periodStart) { where.push("c.period_start = ?"); params.push(f.periodStart); }
  if (f.periodEnd) { where.push("c.period_end = ?"); params.push(f.periodEnd); }
  if (f.search) { where.push("(u.name LIKE ? OR s.name LIKE ? OR s.scheme_code LIKE ?)"); params.push(`%${f.search}%`, `%${f.search}%`, `%${f.search}%`); }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const [rows] = await conn.query(`${CALC_SELECT} ${w} ORDER BY c.period_start DESC, c.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  const [[{ total }]] = await conn.query(
    `SELECT COUNT(*) AS total FROM incentive_calculations c
       INNER JOIN incentive_schemes s ON s.id = c.scheme_id INNER JOIN users u ON u.id = c.employee_id ${w}`,
    params
  );
  return { rows: rows.map(parse), total: Number(total) };
};

// calculations waiting at some approval step (the service filters by who may act)
const listWaiting = async (conn) => {
  const [rows] = await conn.query(`${CALC_SELECT} WHERE c.status IN ('IN_APPROVAL','ON_HOLD') ORDER BY c.submitted_at, c.id`);
  return rows.map(parse);
};

// ---- runs --------------------------------------------------------------------------------
const insertRun = async (conn, r) => {
  const [res] = await conn.query(
    `INSERT INTO incentive_calc_runs (scheme_id, scheme_version, period_start, period_end, period_label, run_by, status, started_at)
     VALUES (?, ?, ?, ?, ?, ?, 'RUNNING', NOW())`,
    [r.scheme_id, r.scheme_version, r.period_start, r.period_end, r.period_label, r.run_by]
  );
  return res.insertId;
};
const finishRun = async (conn, id, r) => {
  await conn.query(
    `UPDATE incentive_calc_runs SET status = ?, employees_total = ?, created_count = ?, updated_count = ?,
            skipped_locked = ?, message = ?, finished_at = NOW() WHERE id = ?`,
    [r.status, r.employees_total || 0, r.created_count || 0, r.updated_count || 0, r.skipped_locked || 0, r.message || null, id]
  );
};
const insertFailedRun = async (conn, r) => {
  await conn.query(
    `INSERT INTO incentive_calc_runs (scheme_id, scheme_version, period_start, period_end, period_label, run_by, status, message, started_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, 'FAILED', ?, NOW(), NOW())`,
    [r.scheme_id, r.scheme_version, r.period_start, r.period_end, r.period_label, r.run_by, String(r.message || "").slice(0, 2000)]
  );
};
const listRuns = async (conn, schemeId, limit = 20) => {
  const [rows] = await conn.query(
    `SELECT r.*, u.name AS run_by_name FROM incentive_calc_runs r LEFT JOIN users u ON u.id = r.run_by
      WHERE r.scheme_id = ? ORDER BY r.id DESC LIMIT ?`,
    [schemeId, limit]
  );
  return rows;
};

module.exports = {
  getCalc, findCalcForUpdate, insertCalc, updateCalc, setApprovalState, replaceSources, insertSnapshot,
  listSources, listSnapshots, listCalcs, listWaiting, insertRun, finishRun, insertFailedRun, listRuns,
};

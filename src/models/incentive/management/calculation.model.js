// models/incentive/management/calculation.model.js — NEW (Incentive Management, Dec 2026)
// Writes of Incentive Management calculations into the existing incentive_calculations table (with the INC3
// columns), and the reads the finalize step and the Incentive Management screens need. A recalculation only
// ever updates a CALCULATED / REJECTED row (the SQL itself checks the status), so approved,
// scheduled, paid and disputed records can never be overwritten by the engine.

const insertCalc = async (conn, c) => {
  const [r] = await conn.query(
    `INSERT INTO incentive_calculations
       (scheme_id, scheme_version, employee_id, period_start, period_end, period_label, measure, method, target_source, target_type,
        target_value, achieved_value, achievement_pct, slab_label, detail, reward_desc, gross_amount, cap_applied,
        combination_amount, combination_applied, adjustment_amount, final_amount, status, formula_json, last_run_id, calculated_by, calculated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'V2', ?, 'V2', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 0, ?, 'CALCULATED', ?, ?, ?, NOW())`,
    [c.scheme_id, c.scheme_version, c.employee_id, c.period_start, c.period_end, c.period_label, c.method, c.target_type,
      c.target_value, c.achieved_value, c.achievement_pct, c.slab_label, c.detail ? String(c.detail).slice(0, 500) : null,
      c.reward_desc ? String(c.reward_desc).slice(0, 255) : null, c.gross_amount, c.cap_applied ? 1 : 0, c.gross_amount,
      JSON.stringify(c.formula), c.last_run_id, c.calculated_by]
  );
  return r.insertId;
};

// recalculation of a provisional row: new figures, approval state cleared, applied adjustments
// kept (they belong to the record), combination / budget flags recomputed by the finalize step
const updateCalc = async (conn, id, c, rowVersion) => {
  const [r] = await conn.query(
    `UPDATE incentive_calculations
        SET scheme_version = ?, period_label = ?, method = ?, target_type = ?, target_value = ?, achieved_value = ?,
            achievement_pct = ?, slab_label = ?, detail = ?, reward_desc = ?, gross_amount = ?, cap_applied = ?,
            combination_amount = 0, combination_applied = NULL, over_budget = 0,
            final_amount = GREATEST(0, ? + adjustment_amount),
            status = 'CALCULATED', current_step = NULL, chain_json = NULL, threshold_exception = 0,
            formula_json = ?, last_run_id = ?, calculated_by = ?, calculated_at = NOW(), row_version = row_version + 1
      WHERE id = ? AND row_version = ? AND status IN ('CALCULATED','REJECTED')`,
    [c.scheme_version, c.period_label, c.method, c.target_type, c.target_value, c.achieved_value, c.achievement_pct,
      c.slab_label, c.detail ? String(c.detail).slice(0, 500) : null, c.reward_desc ? String(c.reward_desc).slice(0, 255) : null,
      c.gross_amount, c.cap_applied ? 1 : 0, c.gross_amount, JSON.stringify(c.formula), c.last_run_id, c.calculated_by, id, rowVersion]
  );
  return r.affectedRows;
};

const lockedFigures = async (conn, id) => {
  const [rows] = await conn.query("SELECT id, status, gross_amount, final_amount, adjustment_amount FROM incentive_calculations WHERE id = ?", [id]);
  return rows[0] ? { ...rows[0], gross_amount: Number(rows[0].gross_amount), final_amount: Number(rows[0].final_amount) } : null;
};

// every calculation of a period (all schemes) for the combination / cap / budget step
const periodCalcs = async (conn, { start, end }) => {
  const [rows] = await conn.query(
    `SELECT c.id, c.scheme_id, c.employee_id, c.status, c.target_type, c.gross_amount, c.combination_amount, c.adjustment_amount,
            c.final_amount, c.row_version, s.combination_rule, s.category, s.priority, s.scheme_kind, s.name AS scheme_name
       FROM incentive_calculations c INNER JOIN incentive_schemes s ON s.id = c.scheme_id
      WHERE c.period_start = ? AND c.period_end = ? AND c.status <> 'VOID'
      ORDER BY c.employee_id, c.id FOR UPDATE`,
    [start, end]
  );
  return rows.map((r) => ({ ...r, id: Number(r.id), gross_amount: Number(r.gross_amount), combination_amount: Number(r.combination_amount) || 0, adjustment_amount: Number(r.adjustment_amount) || 0, final_amount: Number(r.final_amount), priority: r.priority === null ? 99 : Number(r.priority) }));
};
const setCombination = async (conn, id, { combination_amount, combination_applied, final_amount }) => {
  const [r] = await conn.query(
    `UPDATE incentive_calculations SET combination_amount = ?, combination_applied = ?, final_amount = ?, row_version = row_version + 1
      WHERE id = ? AND status IN ('CALCULATED','REJECTED')`,
    [combination_amount, combination_applied ? String(combination_applied).slice(0, 255) : null, final_amount, id]
  );
  return r.affectedRows;
};
const setOverBudget = async (conn, ids, flag) => {
  if (!ids.length) return 0;
  const [r] = await conn.query("UPDATE incentive_calculations SET over_budget = ? WHERE id IN (?) AND status IN ('CALCULATED','REJECTED')", [flag ? 1 : 0, ids]);
  return r.affectedRows;
};

// adjustment applied: the record's own figures stay; adjustment_amount and final_amount follow.
// The new values are computed by the service under the row lock (MySQL evaluates SET left to
// right with updated values, so no column is used in an expression after it is assigned).
const applyAdjustment = async (conn, id, { adjustment_amount, final_amount }, rowVersion) => {
  const [r] = await conn.query(
    "UPDATE incentive_calculations SET adjustment_amount = ?, final_amount = ?, row_version = row_version + 1 WHERE id = ? AND row_version = ?",
    [adjustment_amount, final_amount, id, rowVersion]
  );
  return r.affectedRows;
};

const setStatusFields = async (conn, id, fields, { fromStatuses = null } = {}) => {
  const keys = Object.keys(fields);
  const params = [...keys.map((k) => fields[k]), id];
  let sql = `UPDATE incentive_calculations SET ${keys.map((k) => `${k} = ?`).join(", ")}, row_version = row_version + 1 WHERE id = ?`;
  if (fromStatuses) { sql += " AND status IN (?)"; params.push(fromStatuses); }
  const [r] = await conn.query(sql, params);
  return r.affectedRows;
};

module.exports = { insertCalc, updateCalc, lockedFigures, periodCalcs, setCombination, setOverBudget, applyAdjustment, setStatusFields };

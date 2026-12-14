// models/incentive/incentiveTarget.model.js — NEW (Incentive Management, Release 1, Dec 2026)
// Targets for a calculation. Existing targets are only READ (decision B5: employee_targets for
// SALE / COLLECTION / NEW_DISTRIBUTOR, visit target assignments for visits); scheme-specific
// targets live in incentive_scheme_targets.

// employee_targets of this employee and type lying inside the period, with their categories
// and number of target areas (the same tables My Targets uses).
const employeeTargets = async (conn, { employeeId, targetType, start, end }) => {
  const [rows] = await conn.query(
    `SELECT et.id, et.target_amount, et.start_date, et.end_date, et.duration_type,
            GROUP_CONCAT(DISTINCT etc.category_id) AS category_ids,
            (SELECT COUNT(*) FROM employee_target_areas a WHERE a.employee_target_id = et.id) AS area_count
       FROM employee_targets et
       LEFT JOIN employee_target_categories etc ON etc.employee_target_id = et.id
      WHERE et.user_id = ?
        AND et.target_type = ?
        AND et.start_date >= ? AND et.end_date <= ?
      GROUP BY et.id, et.target_amount, et.start_date, et.end_date, et.duration_type
      ORDER BY et.start_date, et.id`,
    [employeeId, targetType, start, end]
  );
  return rows.map((r) => ({
    id: Number(r.id),
    target_amount: Number(r.target_amount) || 0,
    start_date: r.start_date,
    end_date: r.end_date,
    duration_type: r.duration_type,
    category_ids: r.category_ids ? String(r.category_ids).split(",").map(Number) : [],
    area_count: Number(r.area_count) || 0,
  }));
};

// visit target assignments (visit_target_assignments + details) inside the period;
// visitTypes = the scheme's visit types (empty = all)
const visitTargets = async (conn, { employeeId, start, end, visitTypes = [] }) => {
  const params = [employeeId, start, end];
  let typeSql = "";
  if (visitTypes.length) { typeSql = "AND d.visit_type IN (?)"; params.push(visitTypes); }
  const [rows] = await conn.query(
    `SELECT a.id, a.period_start, a.period_end, a.status, SUM(d.target_value) AS target_value
       FROM visit_target_assignments a
       INNER JOIN visit_target_assignment_details d ON d.assignment_id = a.id
      WHERE a.employee_id = ?
        AND a.period_start >= ? AND a.period_end <= ?
        ${typeSql}
      GROUP BY a.id, a.period_start, a.period_end, a.status
      ORDER BY a.period_start, a.id`,
    params
  );
  return rows.map((r) => ({ id: Number(r.id), period_start: r.period_start, period_end: r.period_end, status: r.status, target_value: Number(r.target_value) || 0 }));
};

const schemeTarget = async (conn, { schemeId, employeeId, start, end }) => {
  const [rows] = await conn.query(
    `SELECT id, target_value FROM incentive_scheme_targets
      WHERE scheme_id = ? AND employee_id = ? AND period_start = ? AND period_end = ?
        AND target_type = ''`, // NEW (Incentive Management): Batch 1 reads only its own single-target rows (all existing rows are '')
    [schemeId, employeeId, start, end]
  );
  return rows[0] ? { id: Number(rows[0].id), target_value: Number(rows[0].target_value) } : null;
};

const listSchemeTargets = async (conn, { schemeId, start, end }) => {
  const [rows] = await conn.query(
    `SELECT t.id, t.employee_id, u.name AS employee_name, t.period_start, t.period_end, t.target_value, t.updated_at
       FROM incentive_scheme_targets t
       INNER JOIN users u ON u.id = t.employee_id
      WHERE t.scheme_id = ? AND t.period_start = ? AND t.period_end = ?
        AND t.target_type = ''
      ORDER BY u.name`, // NEW (Incentive Management): typed typed scheme targets never appear on the Batch 2 targets page
    [schemeId, start, end]
  );
  return rows;
};

const upsertSchemeTarget = async (conn, { schemeId, employeeId, start, end, value, actorId }) => {
  await conn.query(
    `INSERT INTO incentive_scheme_targets (scheme_id, employee_id, period_start, period_end, target_value, created_by, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE target_value = VALUES(target_value), updated_by = VALUES(updated_by)`,
    [schemeId, employeeId, start, end, value, actorId, actorId]
  );
};

module.exports = { employeeTargets, visitTargets, schemeTarget, listSchemeTargets, upsertSchemeTarget };

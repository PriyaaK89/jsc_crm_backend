// models/incentive/management/finance.model.js — NEW (Incentive Management, Dec 2026)
// SQL for adjustments, payouts, rewards, budgets and disputes (the 5 new money tables).
// Nothing here deletes a row: history is kept (cancel / dismiss / resolve change a status).
const num = (v) => (v === null || v === undefined ? null : Number(v));
const CALC_JOIN = `
    INNER JOIN incentive_calculations c ON c.id = X.calculation_id
    INNER JOIN incentive_schemes s ON s.id = c.scheme_id
    INNER JOIN users u ON u.id = c.employee_id`;
const scopeSql = (scope, params, col = "c.employee_id") => {
  if (!scope || scope.all) return "";
  params.push(scope.employeeIds && scope.employeeIds.length ? scope.employeeIds : [0]);
  return ` AND ${col} IN (?)`;
};

// ---------------------------------------------------------------- adjustments
const ADJ_SELECT = `
  SELECT X.id, X.calculation_id, X.amount, X.reason, X.note, X.source, X.dispute_id, X.status,
         X.created_by, cb.name AS created_by_name, X.created_at, X.decided_by, db_.name AS decided_by_name, X.decided_at,
         c.employee_id, u.name AS employee_name, c.scheme_id, s.scheme_code, s.name AS scheme_name, c.period_label, c.status AS calc_status
    FROM incentive_adjustments X ${CALC_JOIN.replace(/X\./g, "X.")}
    LEFT JOIN users cb ON cb.id = X.created_by
    LEFT JOIN users db_ ON db_.id = X.decided_by`;
const parseAdj = (r) => (r ? { ...r, id: Number(r.id), calculation_id: Number(r.calculation_id), amount: Number(r.amount) } : null);
const listAdjustments = async (conn, { status = null, calculationId = null, scope = null } = {}) => {
  const params = [];
  let w = "WHERE 1 = 1";
  if (status) { w += " AND X.status = ?"; params.push(status); }
  if (calculationId) { w += " AND X.calculation_id = ?"; params.push(calculationId); }
  w += scopeSql(scope, params);
  const [rows] = await conn.query(`${ADJ_SELECT} ${w} ORDER BY X.id DESC LIMIT 1000`, params);
  return rows.map(parseAdj);
};
const getAdjustment = async (conn, id, { lock = false } = {}) => {
  if (lock) await conn.query("SELECT id FROM incentive_adjustments WHERE id = ? FOR UPDATE", [id]);
  const [rows] = await conn.query(`${ADJ_SELECT} WHERE X.id = ?`, [id]);
  return parseAdj(rows[0]);
};
const insertAdjustment = async (conn, a) => {
  const [r] = await conn.query(
    "INSERT INTO incentive_adjustments (calculation_id, amount, reason, note, source, dispute_id, status, created_by) VALUES (?, ?, ?, ?, ?, ?, 'SUGGESTED', ?)",
    [a.calculation_id, a.amount, a.reason, a.note || null, a.source || "MANUAL", a.dispute_id || null, a.created_by]
  );
  return r.insertId;
};
// the engine keeps ONE open suggestion for a locked record's recalculation difference
const openEngineSuggestion = async (conn, calculationId) => {
  const [rows] = await conn.query("SELECT id, amount FROM incentive_adjustments WHERE calculation_id = ? AND source = 'ENGINE' AND status = 'SUGGESTED' FOR UPDATE", [calculationId]);
  return rows[0] ? { id: Number(rows[0].id), amount: Number(rows[0].amount) } : null;
};
const updateSuggestion = async (conn, id, amount, note) => {
  await conn.query("UPDATE incentive_adjustments SET amount = ?, note = ? WHERE id = ? AND status = 'SUGGESTED'", [amount, note, id]);
};
const decideAdjustment = async (conn, id, status, actorId) => {
  const [r] = await conn.query("UPDATE incentive_adjustments SET status = ?, decided_by = ?, decided_at = NOW() WHERE id = ? AND status = 'SUGGESTED'", [status, actorId, id]);
  return r.affectedRows;
};
const appliedTotal = async (conn, calculationId) => {
  const [rows] = await conn.query("SELECT COALESCE(SUM(amount), 0) AS t FROM incentive_adjustments WHERE calculation_id = ? AND status = 'APPLIED'", [calculationId]);
  return Number(rows[0].t) || 0;
};

// ---------------------------------------------------------------- payouts
const PAY_SELECT = `
  SELECT X.id, X.calculation_id, X.employee_id, u.name AS employee_name, u.bank_account_number,
         c.scheme_id, s.scheme_code, s.name AS scheme_name, c.period_label,
         DATE_FORMAT(c.period_start, '%Y-%m-%d') AS period_start, DATE_FORMAT(c.period_end, '%Y-%m-%d') AS period_end,
         X.amount, X.payment_mode, DATE_FORMAT(X.payment_date, '%Y-%m-%d') AS payment_date, X.reference, X.narration, X.status,
         X.scheduled_by, sb.name AS scheduled_by_name, X.scheduled_at, X.paid_by, X.paid_at, X.cancelled_by, X.cancelled_at, X.updated_at
    FROM incentive_payouts X
    INNER JOIN incentive_calculations c ON c.id = X.calculation_id
    INNER JOIN incentive_schemes s ON s.id = c.scheme_id
    INNER JOIN users u ON u.id = X.employee_id
    LEFT JOIN users sb ON sb.id = X.scheduled_by`;
const mask = (acc) => {
  const s = String(acc || "").replace(/\s+/g, "");
  return s.length >= 4 ? `XXXX${s.slice(-4)}` : null; // decision 27: last 4 digits only
};
const parsePay = (r) => {
  if (!r) return null;
  const out = { ...r, id: Number(r.id), calculation_id: Number(r.calculation_id), amount: Number(r.amount), bank_account_masked: mask(r.bank_account_number) };
  delete out.bank_account_number; // never sent
  return out;
};
const listPayouts = async (conn, { status = null, statuses = null, employeeId = null, monthStart = null, monthEnd = null, scope = null } = {}) => {
  const params = [];
  let w = "WHERE 1 = 1";
  if (status) { w += " AND X.status = ?"; params.push(status); }
  if (statuses && statuses.length) { w += " AND X.status IN (?)"; params.push(statuses); }
  if (employeeId) { w += " AND X.employee_id = ?"; params.push(employeeId); }
  if (monthStart && monthEnd) { w += " AND ((X.payment_date >= ? AND X.payment_date <= ?) OR (c.period_start <= ? AND c.period_end >= ?))"; params.push(monthStart, monthEnd, monthEnd, monthStart); }
  w += scopeSql(scope, params, "X.employee_id");
  const [rows] = await conn.query(`${PAY_SELECT} ${w} ORDER BY X.id DESC LIMIT 2000`, params);
  return rows.map(parsePay);
};
const getPayout = async (conn, id, { lock = false } = {}) => {
  if (lock) await conn.query("SELECT id FROM incentive_payouts WHERE id = ? FOR UPDATE", [id]);
  const [rows] = await conn.query(`${PAY_SELECT} WHERE X.id = ?`, [id]);
  return parsePay(rows[0]);
};
const activePayoutFor = async (conn, calculationId) => {
  const [rows] = await conn.query("SELECT id, status FROM incentive_payouts WHERE calculation_id = ? AND status <> 'CANCELLED' FOR UPDATE", [calculationId]);
  return rows[0] || null;
};
const insertPayout = async (conn, p) => {
  const [r] = await conn.query(
    `INSERT INTO incentive_payouts (calculation_id, active_key, employee_id, amount, payment_mode, payment_date, reference, narration, status, scheduled_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'SCHEDULED', ?)`,
    [p.calculation_id, p.calculation_id, p.employee_id, p.amount, p.payment_mode, p.payment_date, p.reference || null, p.narration || null, p.scheduled_by]
  );
  return r.insertId;
};
const setPayoutStatus = async (conn, id, fromStatuses, fields) => {
  const keys = Object.keys(fields);
  const [r] = await conn.query(
    `UPDATE incentive_payouts SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ? AND status IN (?)`,
    [...keys.map((k) => fields[k]), id, fromStatuses]
  );
  return r.affectedRows;
};
const payoutByCalc = async (conn, calcIds) => {
  if (!calcIds.length) return {};
  const [rows] = await conn.query("SELECT calculation_id, status, payment_mode FROM incentive_payouts WHERE calculation_id IN (?) AND status <> 'CANCELLED'", [calcIds]);
  return Object.fromEntries(rows.map((r) => [Number(r.calculation_id), r]));
};

// ---------------------------------------------------------------- rewards
const RWD_SELECT = `
  SELECT X.id, X.calculation_id, X.employee_id, u.name AS employee_name, X.scheme_id, s.scheme_code, s.name AS scheme_name,
         DATE_FORMAT(X.period_start, '%Y-%m-%d') AS period_start, DATE_FORMAT(X.period_end, '%Y-%m-%d') AS period_end,
         X.milestone_value, X.reward_type, X.reward_details, X.status, X.created_at, X.updated_by, X.updated_at
    FROM incentive_rewards X
    INNER JOIN incentive_schemes s ON s.id = X.scheme_id
    INNER JOIN users u ON u.id = X.employee_id`;
const parseRwd = (r) => (r ? { ...r, id: Number(r.id), calculation_id: Number(r.calculation_id), milestone_value: num(r.milestone_value) } : null);
const listRewards = async (conn, { status = null, employeeId = null, scope = null } = {}) => {
  const params = [];
  let w = "WHERE 1 = 1";
  if (status) { w += " AND X.status = ?"; params.push(status); }
  if (employeeId) { w += " AND X.employee_id = ?"; params.push(employeeId); }
  w += scopeSql(scope, params, "X.employee_id");
  const [rows] = await conn.query(`${RWD_SELECT} ${w} ORDER BY X.id DESC LIMIT 2000`, params);
  return rows.map(parseRwd);
};
const getReward = async (conn, id, { lock = false } = {}) => {
  if (lock) await conn.query("SELECT id FROM incentive_rewards WHERE id = ? FOR UPDATE", [id]);
  const [rows] = await conn.query(`${RWD_SELECT} WHERE X.id = ?`, [id]);
  return parseRwd(rows[0]);
};
const rewardForCalc = async (conn, calculationId) => {
  const [rows] = await conn.query("SELECT id, status FROM incentive_rewards WHERE calculation_id = ? FOR UPDATE", [calculationId]);
  return rows[0] || null;
};
const insertReward = async (conn, r) => {
  const [res] = await conn.query(
    `INSERT INTO incentive_rewards (calculation_id, employee_id, scheme_id, period_start, period_end, milestone_value, reward_type, reward_details, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'UNLOCKED')`,
    [r.calculation_id, r.employee_id, r.scheme_id, r.period_start, r.period_end, r.milestone_value, r.reward_type, String(r.reward_details).slice(0, 255)]
  );
  return res.insertId;
};
const updateUnlockedReward = async (conn, id, r) => {
  await conn.query("UPDATE incentive_rewards SET milestone_value = ?, reward_type = ?, reward_details = ? WHERE id = ? AND status = 'UNLOCKED'",
    [r.milestone_value, r.reward_type, String(r.reward_details).slice(0, 255), id]);
};
const setRewardStatus = async (conn, id, status, actorId) => {
  const [r] = await conn.query("UPDATE incentive_rewards SET status = ?, updated_by = ? WHERE id = ?", [status, actorId, id]);
  return r.affectedRows;
};

// ---------------------------------------------------------------- budgets
const listBudgets = async (conn, scope = null) => {
  const [rows] = await conn.query(
    `SELECT b.id, b.scope, b.budget_key, b.amount, b.label, b.set_by, u.name AS set_by_name, b.set_at
       FROM incentive_budgets b LEFT JOIN users u ON u.id = b.set_by
      ${scope ? "WHERE b.scope = ?" : ""} ORDER BY b.scope, b.budget_key`,
    scope ? [scope] : []
  );
  return rows.map((r) => ({ ...r, id: Number(r.id), amount: Number(r.amount) }));
};
const getBudget = async (conn, scope, key) => {
  const [rows] = await conn.query("SELECT id, amount FROM incentive_budgets WHERE scope = ? AND budget_key = ?", [scope, key]);
  return rows[0] ? { id: Number(rows[0].id), amount: Number(rows[0].amount) } : null;
};
const upsertBudget = async (conn, b) => {
  await conn.query(
    `INSERT INTO incentive_budgets (scope, budget_key, amount, label, set_by) VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE amount = VALUES(amount), label = VALUES(label), set_by = VALUES(set_by)`,
    [b.scope, b.key, b.amount, b.label || null, b.set_by]
  );
};

// ---------------------------------------------------------------- disputes
const DSP_SELECT = `
  SELECT X.id, X.calculation_id, X.employee_id, u.name AS employee_name, c.scheme_id, s.scheme_code, s.name AS scheme_name,
         c.period_label, DATE_FORMAT(c.period_start, '%Y-%m-%d') AS period_start, DATE_FORMAT(c.period_end, '%Y-%m-%d') AS period_end,
         X.amount, X.from_status, X.reason, X.details, X.status, X.resolution,
         X.raised_by, rb.name AS raised_by_name, X.raised_at, X.resolved_by, rs.name AS resolved_by_name, X.resolved_at
    FROM incentive_disputes X
    INNER JOIN incentive_calculations c ON c.id = X.calculation_id
    INNER JOIN incentive_schemes s ON s.id = c.scheme_id
    INNER JOIN users u ON u.id = X.employee_id
    LEFT JOIN users rb ON rb.id = X.raised_by
    LEFT JOIN users rs ON rs.id = X.resolved_by`;
const parseDsp = (r) => (r ? { ...r, id: Number(r.id), calculation_id: Number(r.calculation_id), amount: Number(r.amount) } : null);
const listDisputes = async (conn, { status = null, employeeId = null, scope = null } = {}) => {
  const params = [];
  let w = "WHERE 1 = 1";
  if (status) { w += " AND X.status = ?"; params.push(status); }
  if (employeeId) { w += " AND X.employee_id = ?"; params.push(employeeId); }
  w += scopeSql(scope, params, "X.employee_id");
  const [rows] = await conn.query(`${DSP_SELECT} ${w} ORDER BY X.id DESC LIMIT 2000`, params);
  return rows.map(parseDsp);
};
const getDispute = async (conn, id, { lock = false } = {}) => {
  if (lock) await conn.query("SELECT id FROM incentive_disputes WHERE id = ? FOR UPDATE", [id]);
  const [rows] = await conn.query(`${DSP_SELECT} WHERE X.id = ?`, [id]);
  return parseDsp(rows[0]);
};
const openDisputeFor = async (conn, calculationId) => {
  const [rows] = await conn.query("SELECT id FROM incentive_disputes WHERE calculation_id = ? AND status = 'OPEN' FOR UPDATE", [calculationId]);
  return rows[0] ? Number(rows[0].id) : null;
};
const insertDispute = async (conn, d) => {
  const [r] = await conn.query(
    `INSERT INTO incentive_disputes (calculation_id, open_key, employee_id, amount, from_status, reason, details, status, raised_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?)`,
    [d.calculation_id, d.calculation_id, d.employee_id, d.amount, d.from_status, d.reason, d.details || null, d.raised_by]
  );
  return r.insertId;
};
const resolveDispute = async (conn, id, { status, resolution, actorId }) => {
  const [r] = await conn.query(
    "UPDATE incentive_disputes SET status = ?, resolution = ?, resolved_by = ?, resolved_at = NOW(), open_key = NULL WHERE id = ? AND status = 'OPEN'",
    [status, resolution, actorId, id]
  );
  return r.affectedRows;
};

module.exports = {
  listAdjustments, getAdjustment, insertAdjustment, openEngineSuggestion, updateSuggestion, decideAdjustment, appliedTotal,
  listPayouts, getPayout, activePayoutFor, insertPayout, setPayoutStatus, payoutByCalc, mask,
  listRewards, getReward, rewardForCalc, insertReward, updateUnlockedReward, setRewardStatus,
  listBudgets, getBudget, upsertBudget,
  listDisputes, getDispute, openDisputeFor, insertDispute, resolveDispute,
};

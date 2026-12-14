// models/incentive/incentiveApproval.model.js — NEW (Incentive Management, Release 1, Dec 2026)
// Approval levels (configuration), approval history (append-only), module settings and the
// audit log (append-only). Nothing in this file deletes or updates history / audit rows.

const getLevels = async (conn) => {
  const [rows] = await conn.query(
    `SELECT l.level_no, l.level_name, l.is_enabled, l.actor_type, l.permission_code, l.min_amount, l.skip_if_no_actor,
            l.updated_by, u.name AS updated_by_name, l.updated_at
       FROM incentive_approval_levels l LEFT JOIN users u ON u.id = l.updated_by
      ORDER BY l.level_no`
  );
  return rows.map((r) => ({
    ...r, level_no: Number(r.level_no), is_enabled: Number(r.is_enabled) === 1,
    skip_if_no_actor: Number(r.skip_if_no_actor) === 1, min_amount: r.min_amount === null ? null : Number(r.min_amount),
  }));
};

const updateLevel = async (conn, levelNo, f, actorId) => {
  await conn.query(
    `UPDATE incentive_approval_levels
        SET level_name = ?, is_enabled = ?, min_amount = ?, skip_if_no_actor = ?, updated_by = ?
      WHERE level_no = ?`,
    [f.level_name, f.is_enabled ? 1 : 0, f.min_amount, f.skip_if_no_actor ? 1 : 0, actorId, levelNo]
  );
};

const insertHistory = async (conn, h) => {
  await conn.query(
    `INSERT INTO incentive_approval_history
       (calculation_id, approval_round, step_index, level_no, level_name, action, actor_id, acted_as, remarks, from_status, to_status, amount)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [h.calculation_id, h.approval_round, h.step_index, h.level_no, h.level_name, h.action, h.actor_id, h.acted_as,
      h.remarks ? String(h.remarks).slice(0, 1000) : null, h.from_status, h.to_status, h.amount]
  );
};

const listHistory = async (conn, calculationId) => {
  const [rows] = await conn.query(
    `SELECT h.id, h.approval_round, h.step_index, h.level_no, h.level_name, h.action, h.actor_id, u.name AS actor_name,
            h.acted_as, h.remarks, h.from_status, h.to_status, h.amount, h.created_at
       FROM incentive_approval_history h LEFT JOIN users u ON u.id = h.actor_id
      WHERE h.calculation_id = ? ORDER BY h.id`,
    [calculationId]
  );
  return rows.map((r) => ({ ...r, amount: Number(r.amount) }));
};

// people who already approved at some step of this approval round (decision C3)
const approversInRound = async (conn, calculationId, round) => {
  const [rows] = await conn.query(
    `SELECT DISTINCT actor_id FROM incentive_approval_history
      WHERE calculation_id = ? AND approval_round = ? AND action = 'APPROVE' AND actor_id IS NOT NULL`,
    [calculationId, round]
  );
  return rows.map((r) => Number(r.actor_id));
};

// ids of calculations a user acted on (lets an approver re-open what they handled)
const calculationIdsActedBy = async (conn, actorId) => {
  const [rows] = await conn.query("SELECT DISTINCT calculation_id FROM incentive_approval_history WHERE actor_id = ?", [actorId]);
  return rows.map((r) => Number(r.calculation_id));
};

// ---- settings -----------------------------------------------------------------------------
const getSettings = async (conn) => {
  const [rows] = await conn.query("SELECT setting_key, setting_value FROM incentive_settings");
  const out = {};
  rows.forEach((r) => { try { out[r.setting_key] = JSON.parse(r.setting_value); } catch (e) { out[r.setting_key] = null; } });
  return out;
};
const setSetting = async (conn, key, value, actorId) => {
  await conn.query(
    `INSERT INTO incentive_settings (setting_key, setting_value, updated_by) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
    [key, JSON.stringify(value), actorId]
  );
};

// ---- audit --------------------------------------------------------------------------------
const audit = async (conn, { entityType, entityId = null, action, actorId, detail = null }) => {
  await conn.query(
    `INSERT INTO incentive_audit_logs (entity_type, entity_id, action, actor_id, detail_json) VALUES (?, ?, ?, ?, ?)`,
    [entityType, entityId, action, actorId, detail === null ? null : JSON.stringify(detail)]
  );
};
const listAudit = async (conn, { entityType, entityId, limit, offset }) => {
  const where = [];
  const params = [];
  if (entityType) { where.push("a.entity_type = ?"); params.push(entityType); }
  if (entityId) { where.push("a.entity_id = ?"); params.push(entityId); }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const [rows] = await conn.query(
    `SELECT a.id, a.entity_type, a.entity_id, a.action, a.actor_id, u.name AS actor_name, a.detail_json, a.created_at
       FROM incentive_audit_logs a LEFT JOIN users u ON u.id = a.actor_id ${w}
      ORDER BY a.id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  const [[{ total }]] = await conn.query(`SELECT COUNT(*) AS total FROM incentive_audit_logs a ${w}`, params);
  return { rows: rows.map((r) => ({ ...r, detail: r.detail_json ? JSON.parse(r.detail_json) : null, detail_json: undefined })), total: Number(total) };
};

module.exports = {
  getLevels, updateLevel, insertHistory, listHistory, approversInRound, calculationIdsActedBy,
  getSettings, setSetting, audit, listAudit,
};

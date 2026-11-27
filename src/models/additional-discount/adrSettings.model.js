// Additional Discount (ADR): settings (adr_settings) and reason master (adr_reasons).
const db = require("../../config/db");
const { DEFAULT_SETTINGS } = require("../../services/additional-discount/adrConstants");

const intOr = (v, d) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : d;
};

// typed settings object; missing keys fall back to the defaults of the migration
const getSettings = async (runner = db) => {
  const [rows] = await runner.query(`SELECT setting_key, setting_value FROM adr_settings`);
  const raw = { ...DEFAULT_SETTINGS };
  for (const r of rows) raw[r.setting_key] = r.setting_value === null ? "" : String(r.setting_value);
  const maxPct = Number(raw.max_discount_pct);
  return {
    raw,
    validity_days: Math.max(1, intOr(raw.validity_days, 30)),
    expiry_warning_days: intOr(raw.expiry_warning_days, 3),
    rsm_job_roles: String(raw.rsm_job_roles || DEFAULT_SETTINGS.rsm_job_roles),
    max_discount_pct: raw.max_discount_pct !== "" && Number.isFinite(maxPct) && maxPct > 0 ? maxPct : null,
    require_attachment: String(raw.require_attachment) === "1",
    max_attachments: Math.max(1, intOr(raw.max_attachments, 5)),
    max_attachment_mb: Math.max(1, intOr(raw.max_attachment_mb, 10)),
    request_prefix: String(raw.request_prefix || "ADR").replace(/[^A-Za-z0-9]/g, "").slice(0, 10) || "ADR",
  };
};

// values: { key: string } — only keys of DEFAULT_SETTINGS are stored
const saveSettings = async (conn, values, userId) => {
  const keys = Object.keys(values).filter((k) => Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, k));
  for (const k of keys) {
    const [r] = await conn.query(`UPDATE adr_settings SET setting_value = ?, updated_by = ? WHERE setting_key = ?`, [values[k], userId, k]);
    if (!r.affectedRows) {
      await conn.query(`INSERT INTO adr_settings (setting_key, setting_value, updated_by) VALUES (?, ?, ?)`, [k, values[k], userId]);
    }
  }
  return keys;
};

const listReasons = async ({ includeInactive = false } = {}, runner = db) => {
  const [rows] = await runner.query(
    `SELECT id, reason, sort_order, is_active FROM adr_reasons
     ${includeInactive ? "" : "WHERE is_active = 1"}
     ORDER BY sort_order ASC, reason ASC`,
  );
  return rows.map((r) => ({ id: Number(r.id), reason: r.reason, sort_order: Number(r.sort_order), is_active: Number(r.is_active) === 1 }));
};

const getReason = async (id, runner = db) => {
  const [rows] = await runner.query(`SELECT id, reason, sort_order, is_active FROM adr_reasons WHERE id = ?`, [id]);
  return rows[0] ? { id: Number(rows[0].id), reason: rows[0].reason, sort_order: Number(rows[0].sort_order), is_active: Number(rows[0].is_active) === 1 } : null;
};

const findReasonByName = async (name, runner = db) => {
  const [rows] = await runner.query(`SELECT id FROM adr_reasons WHERE LOWER(reason) = LOWER(?)`, [name]);
  return rows[0] ? Number(rows[0].id) : null;
};

const addReason = async (conn, { reason, sortOrder }, userId) => {
  // "Other" (999) stays last: new reasons go just before it
  let order = sortOrder;
  if (order === undefined || order === null) {
    const [[m]] = await conn.query(`SELECT COALESCE(MAX(sort_order), 0) AS m FROM adr_reasons WHERE sort_order < 999`);
    order = Number(m.m) + 10;
  }
  const [r] = await conn.query(`INSERT INTO adr_reasons (reason, sort_order, is_active, created_by) VALUES (?, ?, 1, ?)`, [reason, order, userId]);
  return r.insertId;
};

const updateReason = async (conn, id, { reason, sortOrder, isActive }) => {
  const sets = [];
  const params = [];
  if (reason !== undefined) {
    sets.push("reason = ?");
    params.push(reason);
  }
  if (sortOrder !== undefined) {
    sets.push("sort_order = ?");
    params.push(sortOrder);
  }
  if (isActive !== undefined) {
    sets.push("is_active = ?");
    params.push(isActive ? 1 : 0);
  }
  if (!sets.length) return 0;
  const [r] = await conn.query(`UPDATE adr_reasons SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
  return r.affectedRows;
};

module.exports = { getSettings, saveSettings, listReasons, getReason, findReasonByName, addReason, updateReason };

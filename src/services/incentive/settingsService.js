// services/incentive/settingsService.js — NEW (Incentive Management, Release 1, Dec 2026)
// Module settings and the configurable approval levels (decision C1: up to 5 levels, switched
// on/off from the CRM; default Reporting Manager -> Accounts Verification -> Final Approval).
const db = require("../../config/db");
const A = require("../../models/incentive/incentiveApproval.model");
const { MAX_LEVELS, LEVEL_CODES } = require("./incentiveConstants");
const { IncentiveError, bad } = require("./incentiveError");

const getSettings = async (conn = db) => {
  const s = await A.getSettings(conn);
  return {
    module_enabled: s.module_enabled !== false,
    final_admin_threshold: s.final_admin_threshold === null || s.final_admin_threshold === undefined ? null : Number(s.final_admin_threshold),
  };
};

// every change (create, edit, calculate, approve) stops when the module is switched off;
// reading stays available, and the settings themselves can always be changed
const assertEnabled = async (conn = db) => {
  const s = await getSettings(conn);
  if (!s.module_enabled) throw new IncentiveError(503, "MODULE_DISABLED", "The Incentive module is switched off in Incentive Settings.");
};

const getAll = async () => {
  const [settings, levels] = await Promise.all([getSettings(), A.getLevels(db)]);
  return { settings, approval_levels: levels };
};

const updateSettings = async (req) => {
  const b = req.body || {};
  const actorId = Number(req.user.id);
  const out = {};
  if (b.module_enabled !== undefined) out.module_enabled = b.module_enabled === true || b.module_enabled === 1 || b.module_enabled === "true";
  if (b.final_admin_threshold !== undefined) {
    if (b.final_admin_threshold === null || b.final_admin_threshold === "") out.final_admin_threshold = null;
    else {
      const n = Number(b.final_admin_threshold);
      if (!Number.isFinite(n) || n < 0) throw bad("Admin approval threshold must be 0 or more, or empty.");
      out.final_admin_threshold = n;
    }
  }
  if (!Object.keys(out).length) throw bad("Nothing to change.");
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const before = await getSettings(conn);
    for (const [k, v] of Object.entries(out)) await A.setSetting(conn, k, v, actorId);
    await A.audit(conn, { entityType: "SETTINGS", action: "UPDATE", actorId, detail: { before, after: out } });
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  return getAll();
};

// body: { levels: [{ level_no, level_name, is_enabled, min_amount, skip_if_no_actor }] }
// Who acts at each slot is fixed (level 1 = reporting manager, 2-5 = their permission code).
const updateLevels = async (req) => {
  const actorId = Number(req.user.id);
  const raw = (req.body || {}).levels;
  if (!Array.isArray(raw) || !raw.length) throw bad("levels is required.");
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const current = await A.getLevels(conn);
    const byNo = new Map(current.map((l) => [l.level_no, l]));
    const next = new Map(current.map((l) => [l.level_no, { ...l }]));
    raw.forEach((r) => {
      const no = Number(r.level_no);
      if (!Number.isInteger(no) || no < 1 || no > MAX_LEVELS || !byNo.has(no)) throw bad(`Unknown approval level ${r.level_no}.`);
      const l = next.get(no);
      if (r.level_name !== undefined) {
        const name = String(r.level_name || "").trim();
        if (!name || name.length > 60) throw bad(`Level ${no} needs a name (max 60 characters).`);
        l.level_name = name;
      }
      if (r.is_enabled !== undefined) l.is_enabled = r.is_enabled === true || r.is_enabled === 1 || r.is_enabled === "true";
      if (r.min_amount !== undefined) {
        if (r.min_amount === null || r.min_amount === "") l.min_amount = null;
        else {
          const n = Number(r.min_amount);
          if (!Number.isFinite(n) || n < 0) throw bad(`Level ${no}: minimum amount must be 0 or more, or empty.`);
          l.min_amount = n;
        }
      }
      if (r.skip_if_no_actor !== undefined) {
        if (no !== 1) throw bad("Only the Reporting Manager level can be skipped when there is no manager.");
        l.skip_if_no_actor = r.skip_if_no_actor === true || r.skip_if_no_actor === 1 || r.skip_if_no_actor === "true";
      }
    });
    const enabled = [...next.values()].filter((l) => l.is_enabled);
    if (!enabled.length) throw bad("At least one approval level must be switched on.");
    if (!enabled.some((l) => l.min_amount === null)) throw bad("At least one switched-on level must apply to every amount (no minimum).");
    for (const l of next.values()) {
      // the slot's actor is fixed by design; a stale row is corrected here, never changed by the client
      if (l.level_no > 1 && l.permission_code !== LEVEL_CODES[l.level_no]) throw bad(`Level ${l.level_no} is misconfigured in the database (expected ${LEVEL_CODES[l.level_no]}).`);
      await A.updateLevel(conn, l.level_no, l, actorId);
    }
    await A.audit(conn, { entityType: "APPROVAL_LEVELS", action: "UPDATE", actorId, detail: { before: current, after: [...next.values()] } });
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  return getAll();
};

module.exports = { getSettings, assertEnabled, getAll, updateSettings, updateLevels };

// NEW (crm11) — rules that depend on the employee's designation (job_roles.name, read from
// the database on every request; never from the app and never by a hard-coded id).
//
// Additional Discount is not available to these designations. Names are compared after
// normalising case, spaces and punctuation, and must match exactly, so "Area Sales Manager",
// "Regional Sales Manager (R.S.M)" etc. are NOT affected.
const db = require("../config/db");

const ADR_BLOCKED_DESIGNATIONS = Object.freeze(["Sales Officer", "Field Assistant"]);

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z]/g, "");
const BLOCKED = new Set(ADR_BLOCKED_DESIGNATIONS.map(norm));

const isAdrBlockedDesignation = (designation) => BLOCKED.has(norm(designation));

const getDesignation = async (userId, runner = db) => {
  const [[row]] = await runner.query(
    `SELECT jr.name AS designation
     FROM users u
     LEFT JOIN job_roles jr ON jr.id = u.job_role_id
     WHERE u.id = ?`,
    [userId],
  );
  return row ? row.designation || null : null;
};

module.exports = { ADR_BLOCKED_DESIGNATIONS, isAdrBlockedDesignation, getDesignation };

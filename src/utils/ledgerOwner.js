// utils/ledgerOwner.js — NEW (Dec 2026): who a ledger was CREATED for ("New Distributor" owner).
//
// ledgers.employee_under is the CURRENT owner and changes when a ledger is reassigned.
// ledgers.created_for_employee_id (sql/A1_new_distributor_owner.sql) is set once, at creation,
// and never changed, so a reassigned ledger is not counted again as a new distributor for the
// employee who received it.
//
// Until the SQL is run the column does not exist: every helper then falls back to today's
// behaviour (employee_under), so nothing breaks. The check is a portable "SELECT ... LIMIT 0";
// "found" is remembered for good, "missing" is re-checked every 5 minutes so the change
// takes effect after the SQL runs without a restart.
const db = require("../config/db");

const RECHECK_MS = 5 * 60 * 1000;
const cache = {};

const probe = async (key, sql) => {
  const hit = cache[key];
  if (hit && (hit.ok || Date.now() - hit.at < RECHECK_MS)) return hit.ok;
  let ok = false;
  try {
    await db.query(sql);
    ok = true;
  } catch (_) {
    ok = false;
  }
  cache[key] = { ok, at: Date.now() };
  return ok;
};

const hasCreatedForColumn = () =>
  probe("created_for", "SELECT created_for_employee_id FROM ledgers LIMIT 0");

const hasReassignLog = () =>
  probe("reassign_log", "SELECT id FROM ledger_reassign_log LIMIT 0");

/** SQL expression for the employee a ledger counts as a NEW distributor for. */
const newDistributorOwnerSql = async (alias = "l") =>
  (await hasCreatedForColumn())
    ? `COALESCE(${alias}.created_for_employee_id, ${alias}.employee_under)`
    : `${alias}.employee_under`;

/**
 * Records ledger owner changes (single / bulk reassignment, edit, "set primary").
 * rows: [{ ledgerId, fromUserId, toUserId }]; unchanged owners are skipped.
 * Never throws: an owner change must not fail because of the log.
 */
const logReassignments = async (runner, rows, { byUserId = null, source = null } = {}) => {
  const changes = (rows || []).filter(
    (r) => r && r.ledgerId && Number(r.fromUserId || 0) !== Number(r.toUserId || 0),
  );
  if (!changes.length) return 0;
  if (!(await hasReassignLog())) return 0;
  try {
    for (const r of changes) {
      await (runner || db).query(
        `INSERT INTO ledger_reassign_log (ledger_id, from_employee_id, to_employee_id, changed_by, source)
         VALUES (?, ?, ?, ?, ?)`,
        [r.ledgerId, r.fromUserId || null, r.toUserId || null, byUserId, source],
      );
    }
    return changes.length;
  } catch (e) {
    console.error("ledger_reassign_log insert failed:", e.message);
    return 0;
  }
};

/**
 * A ledger created WITHOUT an employee gets its creation owner the first time one is set
 * (only if it has none yet). Called by every owner-change path; harmless when the column is
 * missing or the owner was already set.
 */
const fillCreatedForIfEmpty = async (runner, ledgerId, previousOwner, newOwner) => {
  if (previousOwner !== null && previousOwner !== undefined) return;
  if (newOwner === null || newOwner === undefined || newOwner === "") return;
  if (!(await hasCreatedForColumn())) return;
  await (runner || db).query(
    `UPDATE ledgers SET created_for_employee_id = ? WHERE id = ? AND created_for_employee_id IS NULL`,
    [newOwner, ledgerId],
  );
};

// tests only
const _resetCache = () => { Object.keys(cache).forEach((k) => delete cache[k]); };

module.exports = {
  hasCreatedForColumn, hasReassignLog, newDistributorOwnerSql, logReassignments, fillCreatedForIfEmpty, _resetCache,
};

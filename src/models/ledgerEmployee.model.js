// Ledger ↔ employee assignments (see utils/ledgerAssignment.js for the rules).
// All writes take a connection that is already inside a transaction (the controller opens it).
const { TABLE } = require("../utils/ledgerAssignment");
const { logReassignments, fillCreatedForIfEmpty } = require("../utils/ledgerOwner"); // NEW (Dec 2026)

const LOG_TABLE = "ledger_employee_assignment_log";

// the ledger row, locked when forUpdate = true (two admins editing the same ledger wait for each other)
const getLedger = async (runner, ledgerId, forUpdate = false) => {
  const [rows] = await runner.query(
    `SELECT l.id, l.ledger_name, l.employee_under, ag.group_name
     FROM ledgers l
     LEFT JOIN account_groups ag ON ag.id = l.group_id
     WHERE l.id = ?${forUpdate ? " FOR UPDATE" : ""}`,
    [ledgerId],
  );
  return rows[0] || null;
};

// employees that exist; is_active tells whether they can still be assigned
const getUsers = async (runner, userIds) => {
  if (!userIds.length) return [];
  const [rows] = await runner.query(
    `SELECT id, name, is_active FROM users WHERE id IN (?)`,
    [userIds],
  );
  return rows.map((r) => ({ id: Number(r.id), name: r.name, is_active: Number(r.is_active) !== 0 }));
};

// primary + additional employees of one ledger, for the admin screen
const getAssignment = async (runner, ledgerId) => {
  const [ledgerRows] = await runner.query(
    `SELECT l.id, l.ledger_name, l.employee_under, ag.group_name,
            pu.name AS primary_name, pu.is_active AS primary_active
     FROM ledgers l
     LEFT JOIN account_groups ag ON ag.id = l.group_id
     LEFT JOIN users pu ON pu.id = l.employee_under
     WHERE l.id = ?`,
    [ledgerId],
  );
  const l = ledgerRows[0];
  if (!l) return null;

  const [rows] = await runner.query(
    `SELECT a.user_id, u.name, u.is_active, a.assigned_at, a.assigned_by, ab.name AS assigned_by_name
     FROM ${TABLE} a
     LEFT JOIN users u ON u.id = a.user_id
     LEFT JOIN users ab ON ab.id = a.assigned_by
     WHERE a.ledger_id = ? AND a.is_active = 1
     ORDER BY u.name ASC, a.user_id ASC`,
    [ledgerId],
  );

  const employees = [];
  if (l.employee_under !== null && l.employee_under !== undefined) {
    employees.push({
      user_id: Number(l.employee_under),
      name: l.primary_name || `Employee #${l.employee_under}`,
      is_primary: true,
      is_active_user: Number(l.primary_active) !== 0,
      assigned_at: null,
      assigned_by_name: null,
    });
  }
  for (const r of rows) {
    if (employees.some((e) => e.user_id === Number(r.user_id))) continue;
    employees.push({
      user_id: Number(r.user_id),
      name: r.name || `Employee #${r.user_id}`,
      is_primary: false,
      is_active_user: Number(r.is_active) !== 0,
      assigned_at: r.assigned_at,
      assigned_by_name: r.assigned_by_name || null,
    });
  }

  return {
    ledger_id: Number(l.id),
    ledger_name: l.ledger_name,
    group_name: l.group_name || null,
    primary_employee_id: l.employee_under === null || l.employee_under === undefined ? null : Number(l.employee_under),
    employees,
  };
};

// existing rows (active or not) for these users on this ledger
const getRows = async (runner, ledgerId, userIds) => {
  if (!userIds.length) return [];
  const [rows] = await runner.query(
    `SELECT id, user_id, is_active FROM ${TABLE} WHERE ledger_id = ? AND user_id IN (?)`,
    [ledgerId, userIds],
  );
  return rows.map((r) => ({ id: Number(r.id), user_id: Number(r.user_id), is_active: Number(r.is_active) === 1 }));
};

const log = (conn, ledgerId, userId, action, byUserId, remarks = null) =>
  conn.query(
    `INSERT INTO ${LOG_TABLE} (ledger_id, user_id, action, action_by, remarks) VALUES (?, ?, ?, ?, ?)`,
    [ledgerId, userId, action, byUserId, remarks],
  );

// make userId an active additional employee (new row, or re-activate a removed one)
const activate = async (conn, ledgerId, userId, byUserId) => {
  const [existing] = await getRows(conn, ledgerId, [userId]);
  if (existing && existing.is_active) return false;
  if (existing) {
    await conn.query(
      `UPDATE ${TABLE}
       SET is_active = 1, assigned_by = ?, assigned_at = CURRENT_TIMESTAMP, removed_by = NULL, removed_at = NULL
       WHERE id = ?`,
      [byUserId, existing.id],
    );
  } else {
    await conn.query(
      `INSERT INTO ${TABLE} (ledger_id, user_id, is_active, assigned_by) VALUES (?, ?, 1, ?)`,
      [ledgerId, userId, byUserId],
    );
  }
  return true;
};

// switch an additional employee off (the row stays for history)
const deactivate = async (conn, ledgerId, userId, byUserId) => {
  const [result] = await conn.query(
    `UPDATE ${TABLE}
     SET is_active = 0, removed_by = ?, removed_at = CURRENT_TIMESTAMP
     WHERE ledger_id = ? AND user_id = ? AND is_active = 1`,
    [byUserId, ledgerId, userId],
  );
  return result.affectedRows > 0;
};

// CHANGED (Dec 2026): optional byUserId; the owner change is also written to
// ledger_reassign_log (created_for_employee_id is never changed here).
const setPrimary = async (conn, ledgerId, userId, byUserId = null) => {
  const [[before]] = await conn.query(`SELECT employee_under FROM ledgers WHERE id = ?`, [ledgerId]);
  const result = await conn.query(`UPDATE ledgers SET employee_under = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [
    userId,
    ledgerId,
  ]);
  if (before) {
    await logReassignments(conn, [{ ledgerId, fromUserId: before.employee_under, toUserId: userId }], {
      byUserId,
      source: "SET_PRIMARY",
    });
    await fillCreatedForIfEmpty(conn, ledgerId, before.employee_under, userId);
  }
  return result;
};

module.exports = { getLedger, getUsers, getAssignment, getRows, activate, deactivate, setPrimary, log };

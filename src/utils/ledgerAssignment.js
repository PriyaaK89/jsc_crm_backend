// Ledger ↔ employee assignment (multiple employees per ledger).
//
// A ledger has:
//   - a PRIMARY employee  = ledgers.employee_under (unchanged column). Sales targets, business plan,
//                           performance, dashboards and reports keep crediting this employee only,
//                           so no figure is counted twice.
//   - ADDITIONAL employees = active rows in ledger_employee_assignments (new table).
// An employee is "assigned" to a ledger when he is the primary OR an active additional employee.
// Every place that decides WHO MAY SEE / WORK ON a ledger uses the SQL fragments below.
//
// The fragments take the ledger table alias and return SQL + the params, in order.

const TABLE = "ledger_employee_assignments";

// ledger <alias> is assigned to one user
const assignedToUserSql = (alias, userId) => ({
  sql: `(${alias}.employee_under = ? OR EXISTS (
          SELECT 1 FROM ${TABLE} lea
          WHERE lea.ledger_id = ${alias}.id AND lea.user_id = ? AND lea.is_active = 1))`,
  params: [userId, userId],
});

// ledger <alias> is assigned to any of these users (userIds must be a non-empty array)
const assignedToAnySql = (alias, userIds) => ({
  sql: `(${alias}.employee_under IN (?) OR EXISTS (
          SELECT 1 FROM ${TABLE} lea
          WHERE lea.ledger_id = ${alias}.id AND lea.user_id IN (?) AND lea.is_active = 1))`,
  params: [userIds, userIds],
});

// active additional employee ids of one ledger (numbers)
const getAdditionalEmployeeIds = async (runner, ledgerId) => {
  const [rows] = await runner.query(
    `SELECT user_id FROM ${TABLE} WHERE ledger_id = ? AND is_active = 1`,
    [ledgerId],
  );
  return rows.map((r) => Number(r.user_id));
};

// every employee id assigned to one ledger: [primary (if any), ...additional]
const getAssignedEmployeeIds = async (runner, ledgerId, primaryId) => {
  const extra = await getAdditionalEmployeeIds(runner, ledgerId);
  const ids = [];
  if (primaryId !== null && primaryId !== undefined && primaryId !== "") ids.push(Number(primaryId));
  for (const id of extra) if (!ids.includes(id)) ids.push(id);
  return ids;
};

// is the ledger assigned to this user (primary or additional)?
const isLedgerAssignedTo = async (runner, ledgerId, userId) => {
  const a = assignedToUserSql("l", Number(userId));
  const [rows] = await runner.query(
    `SELECT 1 FROM ledgers l WHERE l.id = ? AND ${a.sql} LIMIT 1`,
    [ledgerId, ...a.params],
  );
  return rows.length > 0;
};

// BEATS: a distributor normally sits in ONE active master beat. When its ledger has several
// employees, it may also sit in the beats of the OTHER employees assigned to that ledger
// (one beat per employee). This fragment is TRUE when the existing beat <otherBeatAlias> may
// keep the party while the beat of employee <uidExpr> also gets it:
//   - the party (<customerAlias>) is a distributor with a ledger,
//   - the other beat belongs to a different employee,
//   - employee <uidExpr> is assigned to that ledger (primary or additional).
// uidExpr: "?" (params returned) or an SQL column such as "b.assigned_user_id" (no params).
const sharedBeatPartySql = (otherBeatAlias, customerAlias, uidExpr = "?", userId = null) => ({
  sql: `(${customerAlias}.type = 'distributor' AND ${customerAlias}.distributor_ledger_id IS NOT NULL
         AND ${uidExpr} IS NOT NULL
         AND ${otherBeatAlias}.assigned_user_id IS NOT NULL AND ${otherBeatAlias}.assigned_user_id <> ${uidExpr}
         AND EXISTS (
           SELECT 1 FROM ledgers sl
           WHERE sl.id = ${customerAlias}.distributor_ledger_id
             AND (sl.employee_under = ${uidExpr} OR EXISTS (
               SELECT 1 FROM ${TABLE} slea
               WHERE slea.ledger_id = sl.id AND slea.user_id = ${uidExpr} AND slea.is_active = 1))))`,
  // one value per "?" above (4)
  params: uidExpr === "?" ? [userId, userId, userId, userId] : [],
});

module.exports = {
  TABLE,
  sharedBeatPartySql,
  assignedToUserSql,
  assignedToAnySql,
  getAdditionalEmployeeIds,
  getAssignedEmployeeIds,
  isLedgerAssignedTo,
};

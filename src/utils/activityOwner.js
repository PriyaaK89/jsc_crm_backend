// Who an activity (sales order, collection) is recorded under.
//
// Rule: an activity belongs to the employee who actually performed it — never automatically to
// the ledger's primary employee.
//   1. The person submitting it is himself assigned to the party ledger (primary OR additional
//      employee): it is his own field work -> recorded under him. Whatever employee the app put
//      in the request is ignored (the APK used to send the ledger's primary employee).
//   2. Otherwise it is an office entry made on behalf of somebody (e.g. a Junior Accountant
//      entering a field employee's order): the employee chosen in the form is kept.
//   3. Nobody chosen: recorded under the person who submitted it.
const { assignedToUserSql } = require("./ledgerAssignment");

const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

// is the user assigned (primary or additional) to at least one of these ledgers?
const isAssignedToAny = async (runner, userId, ledgerIds) => {
  const ids = [...new Set((ledgerIds || []).map(toId).filter(Boolean))];
  if (!userId || !ids.length) return false;
  const a = assignedToUserSql("l", userId);
  const [rows] = await runner.query(
    `SELECT 1 FROM ledgers l WHERE l.id IN (?) AND ${a.sql} LIMIT 1`,
    [ids, ...a.params],
  );
  return rows.length > 0;
};

// Sales order payload: sets assign_employee_id and employee_under_id (the two employee fields of
// a sale; reports use COALESCE of them). Returns the payload (changed in place).
const applySalesPerformer = async (runner, payload, requesterId) => {
  const me = toId(requesterId);
  if (!payload || !me) return payload;
  if (await isAssignedToAny(runner, me, [payload.customer_ledger_id])) {
    payload.assign_employee_id = me;
    payload.employee_under_id = me;
    return payload;
  }
  // office entry: keep the chosen employee (the web form sends it as `employee_under`)
  if (!toId(payload.employee_under_id) && toId(payload.employee_under)) {
    payload.employee_under_id = toId(payload.employee_under);
  }
  if (!toId(payload.assign_employee_id) && !toId(payload.employee_under_id)) {
    payload.assign_employee_id = me;
    payload.employee_under_id = me;
  }
  return payload;
};

// Collection (receipt) payload: employee_under_id is the employee credited with the collection.
const applyReceiptPerformer = async (runner, payload, requesterId) => {
  const me = toId(requesterId);
  if (!payload || !me) return payload;
  const entries = Array.isArray(payload.entries) ? payload.entries : [];
  const ledgerIds = entries.map((e) => e && e.ledger_id);
  if (await isAssignedToAny(runner, me, ledgerIds)) {
    payload.employee_under_id = me;
    return payload;
  }
  if (!toId(payload.employee_under_id)) payload.employee_under_id = me;
  return payload;
};

module.exports = { isAssignedToAny, applySalesPerformer, applyReceiptPerformer };

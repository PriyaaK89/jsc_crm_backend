// services/incentive/management/notify.js — NEW (Incentive Management, Dec 2026)
// Incentive notifications in the EXISTING bell table beat_notifications (decisions 38, 39, 44, 45):
// plan_id NULL, ref_id = the record, type INC_* (the "Incentives" bell category). No new table, no
// change to other modules' rows. Rows are written on the caller's connection inside the transaction
// that performs the state change (assign, final approval, mark paid, raise dispute): a rolled-back
// action leaves no notification, and the record lock taken by that transaction means two requests
// cannot both perform the change.
// Duplicates: one row per (user, type, ref_id) — INSERT ... SELECT ... WHERE NOT EXISTS, which the
// existing index idx_type_ref (type, ref_id, is_read) serves (N1, 12 Dec). Recipients are
// de-duplicated before inserting, so a user who qualifies two ways gets one notice.
const V = require("./constants");

const clip = (s, len) => (s === null || s === undefined ? null : String(s).slice(0, len));
const uniqueIds = (ids) => [...new Set((ids || []).map(Number).filter((x) => Number.isInteger(x) && x > 0))];

const notifyOnce = async (conn, userIds, { type, refId, title, message }) => {
  if (!String(type).startsWith("INC_")) throw new Error("incentive notifications must use an INC_ type");
  const ids = uniqueIds(userIds);
  let written = 0;
  for (const uid of ids) {
    const [r] = await conn.query(
      `INSERT INTO beat_notifications (user_id, plan_id, ref_id, type, title, message)
       SELECT ?, NULL, ?, ?, ?, ? FROM DUAL
        WHERE NOT EXISTS (SELECT 1 FROM beat_notifications WHERE type = ? AND ref_id = ? AND user_id = ? AND plan_id IS NULL)`,
      [uid, refId, type, clip(title, 255), clip(message, 1000), type, refId, uid]
    );
    written += Number(r.affectedRows) || 0;
  }
  return written;
};

// Dispute recipients (decision 45): active Admin / Super Admin and active users explicitly granted
// RESOLVE_INCENTIVE_DISPUTES — never the employee whose record it is. DISTINCT: one row per user.
const disputeRecipients = async (conn, employeeId) => {
  const [rows] = await conn.query(
    `SELECT DISTINCT u.id
       FROM users u
       LEFT JOIN roles r ON r.id = u.role_id
      WHERE u.is_active = 1
        AND u.id <> ?
        AND (r.name IN ('ADMIN', 'SUPER_ADMIN')
             OR EXISTS (SELECT 1 FROM user_permissions up JOIN permissions p ON p.id = up.permission_id
                         WHERE up.user_id = u.id AND up.is_allowed = 1 AND p.code = 'RESOLVE_INCENTIVE_DISPUTES'))`,
    [employeeId]
  );
  return uniqueIds(rows.map((r) => r.id));
};

// "please act" notices are done once the dispute is resolved (only INC_ rows are touched)
const markDisputeNoticesRead = async (conn, disputeId) => {
  await conn.query(
    `UPDATE beat_notifications SET is_read = 1, read_at = NOW()
      WHERE type = ? AND ref_id = ? AND plan_id IS NULL AND is_read = 0`,
    [V.NOTIFY.DISPUTE_RAISED, disputeId]
  );
};

const inr = (x) => `₹${Number(x || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const schemeAssigned = (conn, { employeeId, assignmentId, schemeCode, schemeName, effectiveFrom }) => notifyOnce(conn, [employeeId], {
  type: V.NOTIFY.SCHEME_ASSIGNED, refId: assignmentId,
  title: "New Incentive Scheme Assigned",
  message: `Scheme "${schemeName}" (${schemeCode}) has been assigned to you from ${effectiveFrom}.`,
});
const approved = (conn, { employeeId, calculationId, schemeCode, periodLabel, amount }) => notifyOnce(conn, [employeeId], {
  type: V.NOTIFY.APPROVED, refId: calculationId,
  title: "Incentive Approved",
  message: `Your incentive ${schemeCode} for ${periodLabel} (${inr(amount)}) is finally approved.`,
});
const paid = (conn, { employeeId, calculationId, schemeCode, periodLabel, amount }) => notifyOnce(conn, [employeeId], {
  type: V.NOTIFY.PAID, refId: calculationId,
  title: "Incentive Paid",
  message: `Your incentive ${inr(amount)} (${schemeCode}, ${periodLabel}) has been paid.`,
});
const disputeRaised = async (conn, { disputeId, employeeId, employeeName, schemeCode, periodLabel, reason }) => notifyOnce(conn, await disputeRecipients(conn, employeeId), {
  type: V.NOTIFY.DISPUTE_RAISED, refId: disputeId,
  title: "Incentive Dispute Raised",
  message: `${employeeName}: ${reason} (${schemeCode}, ${periodLabel}).`,
});

module.exports = { notifyOnce, disputeRecipients, markDisputeNoticesRead, schemeAssigned, approved, paid, disputeRaised };

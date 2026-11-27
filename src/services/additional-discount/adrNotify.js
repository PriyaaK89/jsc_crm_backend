// Additional Discount (ADR): in-app notifications in beat_notifications — the table the
// app's bell reads, used the same way by Business Plan and ABS (plan_id NULL,
// ref_id = adr_requests.id, type ADR_*). No new notification system.
//
// Rows are written on the SAME connection / transaction as the decision, so they appear
// exactly when the decision commits and never for a decision that rolled back.
const { ACTION_NOTIFY } = require("./adrConstants");

const clip = (s, n) => (s === null || s === undefined ? null : String(s).slice(0, n));

const notify = async (conn, userIds, { type, title, message, requestId }) => {
  const ids = [...new Set((userIds || []).filter((x) => x !== null && x !== undefined).map(Number).filter((x) => x > 0))];
  if (!ids.length) return 0;
  await conn.query(`INSERT INTO beat_notifications (user_id, plan_id, ref_id, type, title, message) VALUES ?`, [
    ids.map((id) => [id, null, requestId, type, clip(title, 255), clip(message, 1000)]),
  ]);
  return ids.length;
};

// "please act" notifications for a request are done once the stage is decided
const clearActions = async (conn, requestId, types = ACTION_NOTIFY) => {
  await conn.query(
    `UPDATE beat_notifications SET is_read = 1, read_at = NOW()
     WHERE ref_id = ? AND plan_id IS NULL AND is_read = 0 AND type IN (?)`,
    [requestId, types],
  );
};

module.exports = { notify, clearActions };

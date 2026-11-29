// Leave request notifications in beat_notifications - the same table the React bell and the
// APK bell already read (plan_id NULL, ref_id = leave_requests.id, type LEAVE_*), exactly
// like ABS / Business Plan / Additional Discount. No new notification system.
// Rows are written on the caller's connection, inside its transaction.

const clip = (s, n) => (s === null || s === undefined ? null : String(s).slice(0, n));

const notify = async (conn, userIds, { type, title, message, requestId }) => {
  const ids = [...new Set((userIds || []).map(Number).filter((x) => Number.isInteger(x) && x > 0))];
  if (!ids.length) return 0;
  await conn.query(
    `INSERT INTO beat_notifications (user_id, plan_id, ref_id, type, title, message) VALUES ?`,
    [ids.map((id) => [id, null, requestId, type, clip(title, 255), clip(message, 1000)])],
  );
  return ids.length;
};

// the approvers' "please decide" notifications are done once the request is decided / cancelled
const clearSubmitted = async (conn, requestId) => {
  await conn.query(
    `UPDATE beat_notifications SET is_read = 1, read_at = NOW()
     WHERE ref_id = ? AND plan_id IS NULL AND type = 'LEAVE_SUBMITTED' AND is_read = 0`,
    [requestId],
  );
};

const fmt = (ymd) => {
  const [y, m, d] = String(ymd || "").split("-");
  return y && m && d ? `${d}-${m}-${y}` : String(ymd || "");
};
const range = (from, to) => (from === to ? fmt(from) : `${fmt(from)} to ${fmt(to)}`);

module.exports = { notify, clearSubmitted, range };

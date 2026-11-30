// NEW (crm10) — Day-End activity summary of ONE employee for ONE day (APK Day Over).
// Only existing tables are read; nothing is written.
//
//   visits            visits.user_id = employee, created on the day. Every row of `visits`
//                     is a submitted visit (the APK keeps no visit drafts on the server);
//                     visits marked NOT_VERIFIED are left out, the same rule as the
//                     existing "today's visit count" (/get-my-todayVisitCount).
//   sales orders      transaction_approvals SALES created by the employee on the day = the
//                     orders SUBMITTED for approval that day (saved drafts never reach this
//                     table). Counted whatever happened to them later that day.
//   collection        receipts created by the employee with receipt_date = the day, not
//                     cancelled (the dashboard rule: no cancelled RECEIPT ledger
//                     transaction). Receipt requests still in approval (PENDING / RETURNED)
//                     are reported separately and NOT added to the collection amount.
//   new distributors  distributors.created_by = employee, created on the day (onboarding
//                     drafts are in another table and are not counted).
const db = require("../config/db");
const { parsePayload, parseList } = require("./myHistory.model");

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const money = (v) => Math.round(num(v) * 100) / 100;

const NOT_CANCELLED_RECEIPT = `
  r.id NOT IN (
    SELECT lt.reference_id FROM ledger_transactions lt
    WHERE lt.transaction_type = 'RECEIPT' AND lt.is_cancelled = 1 AND lt.reference_id IS NOT NULL
  )`;

const requestAmount = (type, payload) => {
  const p = parsePayload(payload);
  let amount = num(p.grand_total) || num(p.total_amount) || num(p.net_amount);
  if (!amount && type === "RECEIPT") amount = parseList(p.entries).reduce((a, e) => a + num(e.amount), 0);
  return amount;
};

/** today's date as the database sees it (YYYY-MM-DD) */
const today = async (runner = db) => {
  const [[row]] = await runner.query(`SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS d`);
  return row.d;
};

const getDepartmentId = async (userId, runner = db) => {
  const [[row]] = await runner.query(`SELECT department_id FROM users WHERE id = ?`, [userId]);
  return row ? row.department_id : null;
};

const getSummary = async (employeeId, day, runner = db) => {
  const range = [day, day]; // created_at >= day AND created_at < day + 1
  const [[visits], [orders], [receipts], [pendingReceipts], [distributors]] = await Promise.all([
    runner.query(
      `SELECT COUNT(*) AS c FROM visits
       WHERE user_id = ? AND created_at >= ? AND created_at < DATE_ADD(?, INTERVAL 1 DAY)
         AND verification_status <> 'NOT_VERIFIED'`,
      [employeeId, ...range],
    ),
    runner.query(
      `SELECT id, status, payload_json FROM transaction_approvals
       WHERE transaction_type = 'SALES' AND created_by = ?
         AND created_at >= ? AND created_at < DATE_ADD(?, INTERVAL 1 DAY)`,
      [employeeId, ...range],
    ),
    runner.query(
      `SELECT COUNT(*) AS c, COALESCE(SUM(r.total_amount), 0) AS amount FROM receipts r
       WHERE r.created_by = ? AND r.receipt_date >= ? AND r.receipt_date < DATE_ADD(?, INTERVAL 1 DAY)
         AND ${NOT_CANCELLED_RECEIPT}`,
      [employeeId, ...range],
    ),
    runner.query(
      `SELECT id, payload_json FROM transaction_approvals
       WHERE transaction_type = 'RECEIPT' AND created_by = ? AND status IN ('PENDING', 'RETURNED')
         AND created_at >= ? AND created_at < DATE_ADD(?, INTERVAL 1 DAY)`,
      [employeeId, ...range],
    ),
    runner.query(
      `SELECT COUNT(*) AS c FROM distributors
       WHERE created_by = ? AND created_at >= ? AND created_at < DATE_ADD(?, INTERVAL 1 DAY)`,
      [employeeId, ...range],
    ),
  ]);

  const orderValue = orders.reduce((a, o) => a + requestAmount("SALES", o.payload_json), 0);
  const pendingAmount = pendingReceipts.reduce((a, o) => a + requestAmount("RECEIPT", o.payload_json), 0);

  return {
    date: day,
    total_visits: num(visits[0] && visits[0].c),
    sales_orders_submitted: orders.length,
    sales_orders_value: money(orderValue),
    collection_amount: money(receipts[0] && receipts[0].amount),
    collection_receipts: num(receipts[0] && receipts[0].c),
    collection_pending_amount: money(pendingAmount),
    collection_pending_requests: pendingReceipts.length,
    new_distributors: num(distributors[0] && distributors[0].c),
  };
};

module.exports = { today, getDepartmentId, getSummary };

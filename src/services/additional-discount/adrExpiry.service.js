// Additional Discount (ADR): daily maintenance (jobs/adrExpiry.cron.js, or POST /additional-discount/jobs/run).
//   1. "expiring soon" notice: approved, unused balance, valid_till within expiry_warning_days
//   2. EXPIRED: valid_till before today. Unused balance can no longer be used. Sales orders that
//      reserved quantity while the approval was valid keep it and can still be posted.
//   3. Requests waiting for an RSM who is no longer the RSM of the requester's reporting line
//      are re-assigned to the current RSM, or moved to final approval when there is none.
// Each request is handled in its own transaction; one failure never stops the others.
const db = require("../../config/db");
const H = require("../../controllers/business-plan/bpHelpers");
const M = require("../../models/additional-discount/adrRequest.model");
const S = require("../../models/additional-discount/adrSettings.model");
const W = require("./adrWorkflow");
const N = require("./adrNotify");
const C = require("./adrCalc");
const { STATUS, NOTIFY } = require("./adrConstants");

const runDaily = async ({ today = H.todayIST() } = {}) => {
  const settings = await S.getSettings();
  const out = { date: today, warned: 0, expired: 0, rerouted: 0, errors: [] };

  // 1. expiring soon
  const warnUntil = C.addDays(today, settings.expiry_warning_days);
  const [soon] = await db.query(
    `SELECT id FROM adr_requests
     WHERE status IN ('APPROVED','PARTIALLY_APPROVED') AND expiry_warned_at IS NULL
       AND valid_till >= ? AND valid_till <= ? AND approved_discount_value > utilized_discount_value`,
    [today, warnUntil],
  );
  for (const { id } of soon) {
    try {
      await W.txn(async (conn) => {
        const r = await M.getRequest(id, conn, { lock: true });
        if (!r || !["APPROVED", "PARTIALLY_APPROVED"].includes(r.status) || r.expiry_warned_at) return;
        await conn.query(`UPDATE adr_requests SET expiry_warned_at = NOW() WHERE id = ?`, [id]);
        await M.addHistory(conn, { requestId: id, round: r.round_no, event: "EXPIRY_WARNED", actorRole: "SYSTEM", remarks: `Valid till ${r.valid_till}` });
        await N.notify(conn, [r.requested_by], {
          type: NOTIFY.EXPIRING,
          requestId: id,
          title: "Additional discount expiring soon",
          message: `${r.request_no} (${r.party_name}) is valid till ${r.valid_till}. Unused balance: ${C.fmtMoney(r.balance_discount_value)}.`,
        });
        out.warned += 1;
      });
    } catch (err) {
      out.errors.push({ id: Number(id), step: "warn", message: err.message });
    }
  }

  // 2. expire
  const [due] = await db.query(`SELECT id FROM adr_requests WHERE status IN ('APPROVED','PARTIALLY_APPROVED') AND valid_till < ?`, [today]);
  for (const { id } of due) {
    try {
      await W.txn(async (conn) => {
        const r = await M.getRequest(id, conn, { lock: true });
        if (!r || !["APPROVED", "PARTIALLY_APPROVED"].includes(r.status) || !(r.valid_till < today)) return;
        const items = await M.getItems(id, conn);
        const reserved = items.reduce((s, i) => s + i.reserved_qty, 0);
        await M.updateRequest(conn, id, { status: STATUS.EXPIRED });
        await conn.query(`UPDATE adr_requests SET expired_at = NOW() WHERE id = ?`, [id]);
        await M.addHistory(conn, {
          requestId: id,
          round: r.round_no,
          event: "EXPIRED",
          from: r.status,
          to: STATUS.EXPIRED,
          actorRole: "SYSTEM",
          remarks: `Validity ended on ${r.valid_till}`,
          data: { unused_discount_value: r.balance_discount_value, reserved_qty_honoured: C.r3(reserved) },
        });
        await N.notify(conn, [r.requested_by], {
          type: NOTIFY.EXPIRED,
          requestId: id,
          title: "Additional discount expired",
          message: `${r.request_no} (${r.party_name}) expired on ${r.valid_till}. Used ${C.fmtMoney(r.utilized_discount_value)} of ${C.fmtMoney(r.approved_discount_value)}.${reserved > 0 ? " Sales orders already holding quantity can still be posted." : ""}`,
        });
        out.expired += 1;
      });
    } catch (err) {
      out.errors.push({ id: Number(id), step: "expire", message: err.message });
    }
  }

  // 3. RSM stage whose RSM is no longer in the chain
  const [waiting] = await db.query(`SELECT id FROM adr_requests WHERE status = 'PENDING_RSM'`);
  for (const { id } of waiting) {
    try {
      await W.txn(async (conn) => {
        const r = await M.getRequest(id, conn, { lock: true });
        if (!r || r.status !== STATUS.PENDING_RSM) return;
        const before = r.rsm_user_id;
        const res = await W.ensureCurrentRsm(conn, r, settings, 0);
        if (res.moved || (res.rsm && Number(res.rsm.id) !== Number(before))) out.rerouted += 1;
      });
    } catch (err) {
      out.errors.push({ id: Number(id), step: "reroute", message: err.message });
    }
  }
  return out;
};

module.exports = { runDaily };

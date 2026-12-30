// controllers/voucher/voucherCancel.controller.js — NEW (Dec 2026): Tally-like voucher cancellation
//   GET  /vouchers/:type/:id/cancel-preview   what cancelling would do (linked vouchers, bills restored)
//   POST /vouchers/:type/:id/cancel           { reason }  -> cancels (one transaction)
//   GET  /vouchers/:type/:id/cancellation     who / when / why / what was reversed
//   GET  /voucher-cancellations               history list (?type&from&to&search&page&limit)
// :type = SALES | PURCHASE | RECEIPT | PAYMENT | JOURNAL | CONTRA | CREDIT_NOTE | DEBIT_NOTE
const db = require("../../config/db");
const S = require("../../services/voucher/voucherCancel.service");

const send = (res, err) => {
  if (err instanceof S.VoucherCancelError) {
    return res.status(err.status).json({ success: false, message: err.message, code: err.code, ...(err.linked ? { linked: err.linked } : {}) });
  }
  console.error("VOUCHER CANCEL ERROR:", err);
  return res.status(500).json({ success: false, message: "Something went wrong while cancelling the voucher" });
};

const toId = (v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new S.VoucherCancelError(400, "Invalid voucher id", "BAD_ID");
  return n;
};
const ymd = (v, label) => {
  if (v === undefined || v === null || v === "") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v))) throw new S.VoucherCancelError(400, `${label} must be YYYY-MM-DD`, "BAD_DATE");
  return String(v);
};

exports.preview = async (req, res) => {
  try {
    const data = await S.preview(db, req.params.type, toId(req.params.id));
    return res.json({ success: true, data });
  } catch (err) {
    return send(res, err);
  }
};

// shared by the new route and the old DELETE /cancel-party-transaction
const runCancel = async (req, res, { type, id, reason }) => {
  let conn;
  try {
    const t = S.checkType(type);
    const vid = toId(id);
    conn = await db.getConnection();
    await conn.beginTransaction();
    const data = await S.cancelVoucher(conn, { type: t, id: vid, reason, userId: req.user.id });
    await conn.commit();
    return res.json({ success: true, message: `${data.voucher_label} ${data.voucher_no || `#${vid}`} cancelled`, data });
  } catch (err) {
    if (conn) { try { await conn.rollback(); } catch (_) { /* ignore */ } }
    return send(res, err);
  } finally {
    if (conn && conn.release) conn.release();
  }
};
exports.runCancel = runCancel;

exports.cancel = (req, res) => runCancel(req, res, { type: req.params.type, id: req.params.id, reason: (req.body || {}).reason });

// NEW (29 Dec 2026): reactivate a cancelled voucher / delete a voucher permanently
//   GET  /vouchers/:type/:id/reactivate-preview      POST /vouchers/:type/:id/reactivate { reason }
//   GET  /vouchers/:type/:id/delete-preview          POST /vouchers/:type/:id/delete     { reason }
const inTransaction = async (req, res, work, okMessage) => {
  let conn;
  try {
    const t = S.checkType(req.params.type);
    const vid = toId(req.params.id);
    conn = await db.getConnection();
    await conn.beginTransaction();
    const data = await work(conn, { type: t, id: vid, reason: (req.body || {}).reason, userId: req.user.id });
    await conn.commit();
    return res.json({ success: true, message: okMessage(data, vid), data });
  } catch (err) {
    if (conn) { try { await conn.rollback(); } catch (_) { /* ignore */ } }
    return send(res, err);
  } finally {
    if (conn && conn.release) conn.release();
  }
};

exports.reactivatePreview = async (req, res) => {
  try {
    return res.json({ success: true, data: await S.previewReactivate(db, req.params.type, toId(req.params.id)) });
  } catch (err) {
    return send(res, err);
  }
};
exports.reactivate = (req, res) =>
  inTransaction(req, res, S.reactivateVoucher, (d, vid) => `${d.voucher_label} ${d.voucher_no || `#${vid}`} reactivated`);

exports.deletePreview = async (req, res) => {
  try {
    return res.json({ success: true, data: await S.previewDelete(db, req.params.type, toId(req.params.id)) });
  } catch (err) {
    return send(res, err);
  }
};
exports.remove = (req, res) =>
  inTransaction(req, res, S.deleteVoucher, (d, vid) =>
    `${d.voucher_label} ${d.voucher_no || `#${vid}`} deleted permanently${d.number_reused ? " — its number will be used for the next voucher" : ""}`);

exports.getCancellation = async (req, res) => {
  try {
    const data = await S.getCancellation(db, req.params.type, toId(req.params.id));
    if (!data) return res.status(404).json({ success: false, message: "This voucher is not cancelled" });
    return res.json({ success: true, data });
  } catch (err) {
    return send(res, err);
  }
};

exports.list = async (req, res) => {
  try {
    const q = req.query || {};
    const data = await S.listCancellations(db, {
      type: q.type || null,
      from: ymd(q.from, "from"),
      to: ymd(q.to, "to"),
      search: q.search ? String(q.search).trim().slice(0, 100) : "",
      page: q.page,
      limit: q.limit,
    });
    return res.json({ success: true, ...data });
  } catch (err) {
    return send(res, err);
  }
};

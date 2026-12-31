// controllers/voucher/voucherEdit.controller.js — NEW (31 Dec 2026): edit the details of a CANCELLED voucher
//   GET  /vouchers/:type/:id/edit-details     the editable fields / lines, current values, edit history
//   POST /vouchers/:type/:id/edit-details     { reason, changes: { field: value }, lines: [{ id, field: value }] }
//   GET  /vouchers/:type/:id/edit-history     who changed what, when and why
// :type = SALES | PURCHASE | RECEIPT | PAYMENT | JOURNAL | CONTRA | CREDIT_NOTE | DEBIT_NOTE
// The voucher stays cancelled; Reactivate (unchanged) brings it back later with the edited details.
const db = require("../../config/db");
const S = require("../../services/voucher/voucherCancel.service");
const E = require("../../services/voucher/voucherEdit.service");

const send = (res, err) => {
  if (err instanceof S.VoucherCancelError) {
    return res.status(err.status).json({ success: false, message: err.message, code: err.code });
  }
  console.error("VOUCHER EDIT ERROR:", err);
  return res.status(500).json({ success: false, message: "Something went wrong while editing the voucher" });
};

const toId = (v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new S.VoucherCancelError(400, "Invalid voucher id", "BAD_ID");
  return n;
};

exports.getForm = async (req, res) => {
  try {
    return res.json({ success: true, data: await E.getEditForm(db, req.params.type, toId(req.params.id)) });
  } catch (err) {
    return send(res, err);
  }
};

exports.history = async (req, res) => {
  try {
    const type = S.checkType(req.params.type);
    return res.json({ success: true, data: await E.getHistory(db, type, toId(req.params.id)) });
  } catch (err) {
    return send(res, err);
  }
};

exports.save = async (req, res) => {
  let conn;
  try {
    const type = S.checkType(req.params.type);
    const id = toId(req.params.id);
    const body = req.body || {};
    conn = await db.getConnection();
    await conn.beginTransaction();
    const data = await E.saveEdit(conn, { type, id, reason: body.reason, changes: body.changes, lines: body.lines, userId: req.user.id });
    await conn.commit();
    const n = data.changes.length + data.lines.length;
    return res.json({
      success: true,
      message: `${data.voucher_label} ${data.voucher_no || `#${id}`} updated (${n} ${n === 1 ? "change" : "changes"}). It stays cancelled until you reactivate it.`,
      data,
    });
  } catch (err) {
    if (conn) { try { await conn.rollback(); } catch (_) { /* ignore */ } }
    return send(res, err);
  } finally {
    if (conn && conn.release) conn.release();
  }
};

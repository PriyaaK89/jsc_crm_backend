// controllers/voucher/voucherRepost.controller.js — NEW (31 Dec 2026): FULL edit of a CANCELLED voucher
//   GET  /vouchers/:type/:id/full-edit-form  everything the create screen needs to open the voucher in edit mode
//   POST /vouchers/:type/:id/full-edit       the create screen's normal form data + edit_reason
// The POST runs the voucher's OWN create controller (same validation, GST, stock, ledgers, bills,
// rules) in edit mode: same id and number, and the voucher is cancelled again at once
// (services/voucher/voucherRepost.service.js). Reactivate brings the edited voucher back later.
const db = require("../../config/db");
const S = require("../../services/voucher/voucherCancel.service");
const R = require("../../services/voucher/voucherRepost.service");

const CREATE = {
  SALES: () => require("../sales.controller").createSales,
  PURCHASE: () => require("../purchaseTxnMaster.controller").createPurchase,
  RECEIPT: () => require("../receipt.controller").createReceipt,
  PAYMENT: () => require("../payment.controller").createPayment,
  JOURNAL: () => require("../journal.controller").createJournal,
  CONTRA: () => require("../contra.controller").createContra,
  CREDIT_NOTE: () => require("../creditNote.controller").createCreditNote,
  DEBIT_NOTE: () => require("../debitNote.controller").createDebitNote,
};

const send = (res, err) => {
  if (err instanceof S.VoucherCancelError) {
    return res.status(err.status).json({ success: false, message: err.message, code: err.code, error_type: err.code });
  }
  console.error("VOUCHER FULL EDIT ERROR:", err);
  return res.status(500).json({ success: false, message: "Something went wrong while editing the voucher" });
};

const toId = (v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new S.VoucherCancelError(400, "Invalid voucher id", "BAD_ID");
  return n;
};

// NEW (31 Dec 2026): which edits the user may make (Admin / Super Admin: both)
const editRights = (req) => {
  const a = req.access || {};
  const has = (code) => !!a.isAdmin || !!(a.codes && a.codes.has && a.codes.has(code));
  return { allowActive: has("EDIT_ACTIVE_VOUCHER"), allowCancelled: has("EDIT_CANCELLED_VOUCHER") };
};

exports.getForm = async (req, res) => {
  try {
    return res.json({ success: true, data: await R.loadForEdit(db, req.params.type, toId(req.params.id), editRights(req)) }); // CHANGED (31 Dec 2026): + rights
  } catch (err) {
    return send(res, err);
  }
};

// the create controller answers as for a new voucher; the answer is reworded for an edit
const editResponse = (res, info, want) => ({
  status(code) {
    this._code = code;
    return this;
  },
  json(body) {
    const ok = this._code === undefined || this._code < 300;
    if (!ok) {
      // an edit check (voucherRepost.service) failed inside the create controller: its own status / code
      const e = want && want.error;
      if (e instanceof S.VoucherCancelError) return res.status(e.status).json({ ...body, success: false, message: e.message, code: e.code, error_type: e.code });
      return res.status(this._code).json(body); // the create controller's own answer (validation, rules ...)
    }
    // the create controller's own success status (201 for most): the forms check it as on create
    // CHANGED (31 Dec 2026): an active voucher is posted again at once (still_cancelled false)
    const active = !!(want && want.activeEdit);
    const no = (body && body.voucher_no) || info.voucherNo || `#${info.id}`;
    return res.status(this._code || 200).json({
      ...body,
      success: true,
      edited: true,
      still_cancelled: !active,
      active_edit: active,
      voucher_no: body && body.voucher_no ? body.voucher_no : info.voucherNo,
      message: active
        ? `${info.label} ${no} updated. The new figures are posted (ledger, stock and bills).`
        : `${info.label} ${no} saved with your changes. It stays cancelled until you reactivate it.`,
    });
  },
  setHeader: (...a) => res.setHeader(...a),
  set: (...a) => (res.set ? res.set(...a) : undefined),
});

exports.save = async (req, res) => {
  try {
    const type = S.checkType(req.params.type);
    const id = toId(req.params.id);
    const body = req.body || {};
    const reason = String(body.edit_reason || "").trim();
    if (reason.length < 3) throw new S.VoucherCancelError(400, "Give the reason for the change (at least 3 characters)", "REASON_REQUIRED");
    // an edit is never a draft post or a double-click replay
    delete body.draft_id;
    delete body.request_key;
    delete body.edit_reason;
    const [[row]] = await db.query(`SELECT voucher_no FROM ${S.CONFIG[type].table} WHERE id = ?`, [id]);
    if (!row) throw new S.VoucherCancelError(404, `${S.CONFIG[type].label} voucher not found`, "NOT_FOUND");
    req.voucherRepost = { type, id, reason, userId: req.user.id, ...editRights(req) }; // CHANGED (31 Dec 2026): + rights
    const info = { label: S.CONFIG[type].label, voucherNo: row.voucher_no, id };
    return CREATE[type]()(req, editResponse(res, info, req.voucherRepost));
  } catch (err) {
    return send(res, err);
  }
};

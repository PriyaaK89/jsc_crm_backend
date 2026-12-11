// services/drafts/draftPosting.js — NEW (transaction drafts, Dec 2026)
//
// Used INSIDE the eight existing create functions, on their own connection and transaction.
// When the request has no draft_id every function here does nothing, so normal creation
// behaves exactly as before.
//
//   const draftCtx = await draftPosting.begin(connection, req, "PURCHASE");   // after beginTransaction
//   ... existing upload code ...
//   if (!bill_t_image) bill_t_image = draftPosting.attachmentPath(draftCtx, "bill_t_image");
//   ... existing validation, voucher number, inserts, postings, sequence update ...
//   await draftPosting.finish(connection, draftCtx, req, { referenceId, voucherNo });  // before commit
//   await connection.commit();
//   draftPosting.afterCommit(draftCtx);                                        // after commit
//   catch: after rollback -> if (draftPosting.sendDraftError(res, error)) return;
//
// begin() locks the draft row (SELECT ... FOR UPDATE) on the voucher's own connection, so a
// second post of the same draft waits until the first commits or rolls back, then sees
// POSTED and is refused. finish() marks the draft POSTED and its used files LINKED in the
// same transaction, so they commit or roll back together with the voucher. MinIO objects
// are removed only in afterCommit().

const draftModel = require("../../models/transactionDraft.model");
const draftFiles = require("./draftFiles");
const { DRAFT_TYPES } = require("./draftTypes");
const { DraftError, isDraftError, sendDraftError } = require("./draftError");
const { draftAccess, canSee, canModify } = require("./draftPermissions");

const parseFieldList = (raw) => {
  if (raw === undefined || raw === null || raw === "") return [];
  if (Array.isArray(raw)) return raw.map(String);
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : [];
  } catch (e) {
    return String(raw).split(",").map((s) => s.trim()).filter(Boolean);
  }
};

// files uploaded with THIS create request (multer .fields() or .single("attachment"))
const newUploadFields = (req) => {
  const set = new Set(Object.keys(req.files || {}).filter((k) => req.files[k] && req.files[k][0]));
  if (req.file && req.file.fieldname) set.add(req.file.fieldname);
  return set;
};

const begin = async (connection, req, type) => {
  const raw = req.body ? req.body.draft_id : undefined;
  if (raw === undefined || raw === null || raw === "" || raw === "null" || raw === "undefined") return null;
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new DraftError(400, "INVALID_DRAFT", "Invalid draft id.");

  // who may post it: the owner (with any draft permission) or Admin / Super Admin /
  // MANAGE_ALL_TRANSACTION_DRAFTS. The create permission itself was checked by the route.
  const acc = await draftAccess(req);
  if (!acc.view) throw new DraftError(403, "DRAFT_PERMISSION_DENIED", "You do not have permission to use transaction drafts.");
  const draft = await draftModel.lockDraftRow(connection, id);
  if (!canSee(draft, acc)) throw new DraftError(404, "DRAFT_NOT_FOUND", "Draft not found.");
  // REVIEW_ALL_TRANSACTION_DRAFTS (read only) can see another user's draft but never post it
  if (!canModify(draft, acc)) throw new DraftError(403, "DRAFT_PERMISSION_DENIED", "You can view this draft but not post it (it belongs to another user).");
  if (draft.transaction_type !== type) {
    throw new DraftError(409, "DRAFT_TYPE_MISMATCH", `Draft #${id} is not a ${type.replace("_", " ").toLowerCase()} draft.`);
  }
  if (draft.status === "POSTED") {
    throw new DraftError(409, "DRAFT_ALREADY_POSTED",
      `Draft #${id} is already posted as voucher ${draft.posted_voucher_no}.`,
      { draft_id: id, voucher_no: draft.posted_voucher_no, reference_id: draft.posted_reference_id });
  }
  if (draft.status !== "DRAFT") throw new DraftError(409, "DRAFT_DISCARDED", `Draft #${id} has been deleted.`, { draft_id: id });

  const active = await draftModel.activeAttachments(connection, id, { lock: true });
  const byField = {};
  for (const a of active) byField[a.field_name] = a;

  return {
    id,
    type,
    table: DRAFT_TYPES[type].table,
    attachments: byField,
    // fields whose saved draft file the user kept on the form (sent by the CRM)
    useFields: new Set(parseFieldList(req.body.draft_use_attachments)),
    newUploads: newUploadFields(req),
    toRemove: [],
  };
};

// path of the draft's file for a field, when the form kept it and no new file was uploaded
const attachmentPath = (ctx, field) => {
  if (!ctx) return null;
  const a = ctx.attachments[field];
  if (!a || !ctx.useFields.has(field) || ctx.newUploads.has(field)) return null;
  return a.file_path;
};

const finish = async (connection, ctx, req, { referenceId, voucherNo }) => {
  if (!ctx) return;
  const changed = await draftModel.markPosted(connection, ctx.id, {
    table: ctx.table,
    referenceId,
    voucherNo,
    userId: req.user.id,
  });
  if (changed !== 1) {
    // cannot happen while the row is locked; kept as a last guard against a second voucher
    throw new DraftError(409, "DRAFT_ALREADY_POSTED", `Draft #${ctx.id} is no longer open.`, { draft_id: ctx.id });
  }
  for (const [field, a] of Object.entries(ctx.attachments)) {
    if (attachmentPath(ctx, field)) {
      await draftModel.setAttachmentStatus(connection, a.id, "LINKED", { table: ctx.table, referenceId });
    } else {
      // replaced by a new upload, or removed on the form: no longer used by anything
      await draftModel.setAttachmentStatus(connection, a.id, ctx.newUploads.has(field) ? "REPLACED" : "REMOVED");
      ctx.toRemove.push({ id: a.id, file_path: a.file_path });
    }
  }
};

// call after a successful commit only; never throws, never delays the response
const afterCommit = (ctx) => {
  if (!ctx || !ctx.toRemove.length) return;
  draftFiles.removeUnusedObjects(ctx.toRemove).catch((err) => console.error("[drafts] afterCommit", err.message));
};

// extra fields for the success response
const responseInfo = (ctx) => (ctx ? { draft: { id: ctx.id, status: "POSTED" } } : {});

module.exports = { begin, attachmentPath, finish, afterCommit, responseInfo, isDraftError, sendDraftError };

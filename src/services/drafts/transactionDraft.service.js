// services/drafts/transactionDraft.service.js — NEW (transaction drafts, Dec 2026)
// Save, edit, read, list and discard drafts of the eight direct transactions.
// A draft is stored ONLY in transaction_drafts / transaction_draft_attachments: nothing here
// touches vouchers, ledger postings, stock, bill references or voucher numbers.
// Posting is done by the existing create APIs (see draftPosting.js).

const db = require("../../config/db");
const { draftAccess, canSee, canModify, flagsFor } = require("./draftPermissions");
const draftModel = require("../../models/transactionDraft.model");
const draftFiles = require("./draftFiles");
const { DRAFT_TYPES, STATUSES, isDraftType } = require("./draftTypes");
const { DraftError } = require("./draftError");

const MAX_FORM_STATE_BYTES = 2 * 1024 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ------------------------------------------------------------------ access

// Who may do what is decided in draftPermissions.js (Permission Management codes,
// module "Transaction Drafts"; Admin / Super Admin pass every check).

// ------------------------------------------------------------------ input checks

const cleanText = (v, max) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
};

const cleanId = (v) => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const cleanAmount = (v) => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};

const cleanDate = (v) => {
  if (v === undefined || v === null || v === "") return null;
  const s = String(v).slice(0, 10);
  if (!DATE_RE.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : s;
};

// form_state arrives as a JSON string (multipart) or an object (JSON body)
const cleanFormState = (raw) => {
  let obj = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch (e) {
      throw new DraftError(400, "INVALID_FORM_STATE", "The draft data is not valid.");
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new DraftError(400, "INVALID_FORM_STATE", "The draft data is missing.");
  }
  const text = JSON.stringify(obj);
  if (Buffer.byteLength(text, "utf8") > MAX_FORM_STATE_BYTES) {
    throw new DraftError(400, "FORM_STATE_TOO_LARGE", "The draft is too large to save (limit 2 MB).");
  }
  return text;
};

const parseList = (raw) => {
  if (raw === undefined || raw === null || raw === "") return [];
  if (Array.isArray(raw)) return raw.map(String);
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : [String(v)];
  } catch (e) {
    return String(raw).split(",").map((s) => s.trim()).filter(Boolean);
  }
};

// rejects files sent for a field this transaction type does not have
const checkFileFields = (files, type) => {
  const allowed = DRAFT_TYPES[type].attachmentFields;
  for (const field of Object.keys(files || {})) {
    if (!allowed.includes(field)) {
      throw new DraftError(400, "ATTACHMENT_NOT_ALLOWED", `This transaction type has no "${field}" attachment.`);
    }
  }
};

const draftFieldsFrom = (body, userId) => ({
  party_ledger_id: cleanId(body.party_ledger_id),
  party_name: cleanText(body.party_name, 255),
  voucher_date: cleanDate(body.voucher_date),
  total_amount: cleanAmount(body.total_amount),
  summary: cleanText(body.summary, 255),
  form_state: cleanFormState(body.form_state),
  form_state_version: cleanId(body.form_state_version) || 1,
  user_id: userId,
});

// ------------------------------------------------------------------ read

const shapeDraft = (row) => ({
  ...row,
  total_amount: row.total_amount === null ? null : Number(row.total_amount),
  version: Number(row.version),
});

const getDraft = async (req, id) => {
  const acc = await draftAccess(req);
  const row = await draftModel.getDraftDetail(db, id);
  if (!canSee(row, acc)) throw new DraftError(404, "DRAFT_NOT_FOUND", "Draft not found.");
  let formState = {};
  try {
    formState = JSON.parse(row.form_state || "{}");
  } catch (e) {
    formState = {};
  }
  const attachments = await draftFiles.withLinks(await draftModel.visibleAttachments(db, id));
  const { form_state, ...rest } = row; // eslint-disable-line no-unused-vars
  return { ...shapeDraft(rest), ...flagsFor(rest, acc), form_state: formState, attachments };
};

const listDrafts = async (req, q) => {
  const acc = await draftAccess(req);
  if (!acc.view) throw new DraftError(403, "DRAFT_PERMISSION_DENIED", "You do not have permission to view transaction drafts.");
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(q.limit, 10) || 20));

  const type = q.transaction_type ? String(q.transaction_type).toUpperCase() : null;
  if (type && !isDraftType(type)) throw new DraftError(400, "INVALID_TYPE", "Unknown transaction type.");

  // default: open drafts only; "ALL" shows every status
  let status = q.status ? String(q.status).toUpperCase() : "DRAFT";
  if (status === "ALL") status = null;
  else if (!STATUSES.includes(status)) throw new DraftError(400, "INVALID_STATUS", "Unknown draft status.");

  const fromDate = q.from_date ? cleanDate(q.from_date) : null;
  const toDate = q.to_date ? cleanDate(q.to_date) : null;
  if ((q.from_date && !fromDate) || (q.to_date && !toDate)) {
    throw new DraftError(400, "INVALID_DATE", "Dates must be YYYY-MM-DD.");
  }

  // own drafts only, unless Admin / Super Admin / MANAGE_ALL_TRANSACTION_DRAFTS (everyone, or one owner when asked)
  const ownerId = acc.seeAll ? (String(q.created_by || "").toLowerCase() === "me" ? acc.userId : cleanId(q.created_by)) : acc.userId;

  const { rows, total } = await draftModel.listDrafts(db, {
    ownerId,
    transactionType: type,
    status,
    fromDate,
    toDate,
    search: cleanText(q.search, 100),
    limit,
    offset: (page - 1) * limit,
  });

  return {
    data: rows.map((r) => ({ ...shapeDraft(r), ...flagsFor(r, acc), attachment_count: Number(r.attachment_count) })),
    pagination: { page, limit, total, total_pages: Math.max(1, Math.ceil(total / limit)) },
    is_admin: acc.isAdmin,
    can_manage_all: acc.all, // may change / delete / post every user's drafts
    can_see_all: acc.seeAll, // sees every user's drafts (Owner column, owner filter)
  };
};

// ------------------------------------------------------------------ create

const createDraft = async (req) => {
  const acc = await draftAccess(req);
  if (!acc.create) throw new DraftError(403, "DRAFT_PERMISSION_DENIED", "You do not have permission to save transaction drafts.");
  const body = req.body || {};
  const type = String(body.transaction_type || "").toUpperCase();
  if (!isDraftType(type)) throw new DraftError(400, "INVALID_TYPE", "Unknown transaction type.");
  checkFileFields(req.files, type);
  const fields = draftFieldsFrom(body, req.user.id);
  const clientKey = UUID_RE.test(String(body.client_request_key || "")) ? String(body.client_request_key).toLowerCase() : null;

  // repeated first save (double click / retry): return the draft already created
  if (clientKey) {
    const existing = await draftModel.findByClientKey(db, req.user.id, clientKey);
    if (existing) return { draft: await getDraft(req, existing.id), duplicate: true };
  }

  const uploaded = await draftFiles.uploadDraftFiles(req.files, DRAFT_TYPES[type].attachmentFields);
  const conn = await db.getConnection();
  let draftId = null;
  try {
    await conn.beginTransaction();
    draftId = await draftModel.insertDraft(conn, { ...fields, transaction_type: type, client_request_key: clientKey });
    for (const u of uploaded) await draftModel.insertAttachment(conn, { ...u, draft_id: draftId, user_id: req.user.id });
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    // nothing refers to the files uploaded for this request any more
    await draftFiles.removeUnusedObjects(uploaded.map((u) => ({ id: null, file_path: u.file_path })));
    if (err && err.code === "ER_DUP_ENTRY" && clientKey) {
      const existing = await draftModel.findByClientKey(db, req.user.id, clientKey);
      if (existing) return { draft: await getDraft(req, existing.id), duplicate: true };
    }
    throw err;
  } finally {
    conn.release();
  }
  return { draft: await getDraft(req, draftId), duplicate: false };
};

// ------------------------------------------------------------------ update

const updateDraft = async (req, id) => {
  const body = req.body || {};
  const expectedVersion = cleanId(body.version);
  if (!expectedVersion) throw new DraftError(400, "VERSION_REQUIRED", "The draft version is required.");

  const acc = await draftAccess(req);
  const current = await draftModel.getDraftRow(db, id);
  if (!canSee(current, acc)) throw new DraftError(404, "DRAFT_NOT_FOUND", "Draft not found.");
  if (!acc.edit) throw new DraftError(403, "DRAFT_PERMISSION_DENIED", "You do not have permission to edit transaction drafts.");
  if (!canModify(current, acc)) throw new DraftError(403, "DRAFT_PERMISSION_DENIED", "You can view this draft but not change it (it belongs to another user).");
  const type = current.transaction_type;
  checkFileFields(req.files, type);
  const fields = draftFieldsFrom(body, req.user.id);
  const removeFields = parseList(body.remove_attachments).filter((f) => DRAFT_TYPES[type].attachmentFields.includes(f));

  const uploaded = await draftFiles.uploadDraftFiles(req.files, DRAFT_TYPES[type].attachmentFields);
  const conn = await db.getConnection();
  const unused = []; // draft files to remove from MinIO after commit
  try {
    await conn.beginTransaction();
    const locked = await draftModel.lockDraftRow(conn, id);
    if (!canSee(locked, acc)) throw new DraftError(404, "DRAFT_NOT_FOUND", "Draft not found.");
    if (!canModify(locked, acc)) throw new DraftError(403, "DRAFT_PERMISSION_DENIED", "You can view this draft but not change it (it belongs to another user).");
    if (locked.status !== "DRAFT") {
      throw new DraftError(409, "DRAFT_NOT_EDITABLE", locked.status === "POSTED"
        ? `Draft #${id} is already posted as voucher ${locked.posted_voucher_no}.`
        : `Draft #${id} has been deleted.`, { status: locked.status, voucher_no: locked.posted_voucher_no || null });
    }
    if (Number(locked.version) !== expectedVersion) {
      throw new DraftError(409, "DRAFT_VERSION_CONFLICT",
        "This draft was changed by someone else. Reload it before saving.", { current_version: Number(locked.version) });
    }
    const changed = await draftModel.updateDraft(conn, id, expectedVersion, fields);
    if (changed !== 1) {
      throw new DraftError(409, "DRAFT_VERSION_CONFLICT", "This draft was changed by someone else. Reload it before saving.");
    }

    // the old file of a field leaves when a new one arrives (REPLACED) or the user removed it (REMOVED)
    const newFields = new Set(uploaded.map((u) => u.field_name));
    const active = await draftModel.activeAttachments(conn, id, { lock: true });
    for (const a of active) {
      if (newFields.has(a.field_name)) {
        await draftModel.setAttachmentStatus(conn, a.id, "REPLACED");
        unused.push({ id: a.id, file_path: a.file_path });
      } else if (removeFields.includes(a.field_name)) {
        await draftModel.setAttachmentStatus(conn, a.id, "REMOVED");
        unused.push({ id: a.id, file_path: a.file_path });
      }
    }
    for (const u of uploaded) await draftModel.insertAttachment(conn, { ...u, draft_id: id, user_id: req.user.id });
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    await draftFiles.removeUnusedObjects(uploaded.map((u) => ({ id: null, file_path: u.file_path })));
    throw err;
  } finally {
    conn.release();
  }
  // only after commit: the old files are no longer referenced by this draft
  await draftFiles.removeUnusedObjects(unused);
  return getDraft(req, id);
};

// ------------------------------------------------------------------ discard (delete)

const discardDraft = async (req, id) => {
  const acc = await draftAccess(req);
  const reason = cleanText(req.body && req.body.reason, 255);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const locked = await draftModel.lockDraftRow(conn, id);
    if (!canSee(locked, acc)) throw new DraftError(404, "DRAFT_NOT_FOUND", "Draft not found.");
    if (!acc.delete) throw new DraftError(403, "DRAFT_PERMISSION_DENIED", "You do not have permission to delete transaction drafts.");
    if (!canModify(locked, acc)) throw new DraftError(403, "DRAFT_PERMISSION_DENIED", "You can view this draft but not delete it (it belongs to another user).");
    if (locked.status === "POSTED") {
      throw new DraftError(409, "DRAFT_NOT_EDITABLE", "A posted draft cannot be deleted.", { voucher_no: locked.posted_voucher_no });
    }
    if (locked.status === "DISCARDED") throw new DraftError(409, "DRAFT_NOT_EDITABLE", `Draft #${id} is already deleted.`);
    await draftModel.discardDraft(conn, id, req.user.id, reason);
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  // files of a deleted draft are kept for audit
  return { id, status: "DISCARDED" };
};

module.exports = { getDraft, listDrafts, createDraft, updateDraft, discardDraft };

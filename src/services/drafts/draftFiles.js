// services/drafts/draftFiles.js — NEW (transaction drafts, Dec 2026)
// MinIO side of draft attachments. Uploads use the existing helper (same limits, same bucket).
// Removal is only ever called AFTER the database change that stopped using the file has
// committed, and it re-checks that no voucher and no active/linked draft row uses the path.

const db = require("../../config/db");
const minioClient = require("../../config/minio");
const { uploadFileToMinio, getPresignedUrl } = require("../../utils/fileUpload");
const draftModel = require("../../models/transactionDraft.model");
const { VOUCHER_FILE_COLUMNS } = require("./draftTypes");

const BUCKET = process.env.MINIO_BUCKET;
const LINK_SECONDS = 15 * 60;

// uploads every file of the request that belongs to an allowed field
// -> [{ field_name, file_path, original_name, mime_type, size_bytes }]
const uploadDraftFiles = async (files, allowedFields) => {
  const uploaded = [];
  try {
    for (const field of allowedFields) {
      const file = files && files[field] && files[field][0];
      if (!file) continue;
      const r = await uploadFileToMinio(file, "txn_drafts");
      uploaded.push({
        field_name: field,
        file_path: r.object_path,
        original_name: file.originalname || null,
        mime_type: file.mimetype || null,
        size_bytes: Number.isFinite(file.size) ? file.size : null,
      });
    }
    return uploaded;
  } catch (err) {
    // a later file failed: remove the ones already uploaded for this request
    await removeUnusedObjects(uploaded.map((u) => ({ id: null, file_path: u.file_path })));
    throw err;
  }
};

// removes objects that are no longer used; never throws (a failure is logged and the row
// keeps its path, so it can be cleaned up later)
const removeUnusedObjects = async (items) => {
  for (const it of items || []) {
    try {
      if (!it || !it.file_path) continue;
      if (await draftModel.isPathInUse(db, it.file_path, VOUCHER_FILE_COLUMNS)) continue;
      await minioClient.removeObject(BUCKET, it.file_path);
      if (it.id) await draftModel.markObjectDeleted(db, it.id);
    } catch (err) {
      console.error("[drafts] could not remove draft file", it && it.file_path, err.message);
    }
  }
};

const withLinks = async (attachments) => {
  const out = [];
  for (const a of attachments) {
    let url = null;
    try {
      url = await getPresignedUrl(a.file_path, LINK_SECONDS);
    } catch (err) {
      url = null;
    }
    out.push({
      id: a.id,
      field_name: a.field_name,
      original_name: a.original_name,
      mime_type: a.mime_type,
      size_bytes: a.size_bytes,
      status: a.status,
      uploaded_at: a.uploaded_at,
      url,
    });
  }
  return out;
};

module.exports = { uploadDraftFiles, removeUnusedObjects, withLinks };

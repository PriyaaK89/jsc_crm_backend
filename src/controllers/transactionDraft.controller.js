// controllers/transactionDraft.controller.js — NEW (transaction drafts, Dec 2026)
// HTTP layer for saving, editing, reading, listing and deleting drafts.
// Posting a draft is done by the existing create APIs with draft_id (see draftPosting.js).

const service = require("../services/drafts/transactionDraft.service");
const { sendDraftError } = require("../services/drafts/draftError");

const idParam = (req) => {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
};

const fail = (res, err, label) => {
  if (sendDraftError(res, err)) return;
  console.error(`[drafts] ${label}`, err);
  return res.status(500).json({ success: false, message: err.message || "Something went wrong" });
};

exports.listDrafts = async (req, res) => {
  try {
    const r = await service.listDrafts(req, req.query || {});
    return res.status(200).json({ success: true, data: r.data, pagination: r.pagination, is_admin: r.is_admin, can_manage_all: r.can_manage_all, can_see_all: r.can_see_all });
  } catch (err) {
    return fail(res, err, "listDrafts");
  }
};

exports.getDraft = async (req, res) => {
  const id = idParam(req);
  if (!id) return res.status(404).json({ success: false, error_type: "DRAFT_NOT_FOUND", message: "Draft not found." });
  try {
    const data = await service.getDraft(req, id);
    return res.status(200).json({ success: true, data });
  } catch (err) {
    return fail(res, err, "getDraft");
  }
};

exports.createDraft = async (req, res) => {
  try {
    const { draft, duplicate } = await service.createDraft(req);
    return res.status(duplicate ? 200 : 201).json({
      success: true,
      message: `Draft #${draft.id} saved`,
      data: draft,
      ...(duplicate ? { duplicate_request: true } : {}),
    });
  } catch (err) {
    return fail(res, err, "createDraft");
  }
};

exports.updateDraft = async (req, res) => {
  const id = idParam(req);
  if (!id) return res.status(404).json({ success: false, error_type: "DRAFT_NOT_FOUND", message: "Draft not found." });
  try {
    const data = await service.updateDraft(req, id);
    return res.status(200).json({ success: true, message: `Draft #${id} saved`, data });
  } catch (err) {
    return fail(res, err, "updateDraft");
  }
};

exports.discardDraft = async (req, res) => {
  const id = idParam(req);
  if (!id) return res.status(404).json({ success: false, error_type: "DRAFT_NOT_FOUND", message: "Draft not found." });
  try {
    const data = await service.discardDraft(req, id);
    return res.status(200).json({ success: true, message: `Draft #${id} deleted`, data });
  } catch (err) {
    return fail(res, err, "discardDraft");
  }
};

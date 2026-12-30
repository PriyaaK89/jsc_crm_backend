// NEW (Dec 2026 - Package HR): saved drafts for the Offer Letter, Joining Letter and Create User forms.
// Table: hr_form_drafts (sql/HR1_hr_form_drafts.sql).
// A draft is only the form's details. Verify Documents keeps reading employee_documents, which only
// a successful upload (document.controller.uploadEmployeeLetter) writes, so drafts never show there.
const db = require("../config/db");

const LETTER_TYPES = ["offer_letter", "joining_letter"];
const USER_DRAFT = "create_user";
const MAX_DRAFT_BYTES = 512 * 1024; // the form is text only; 512 KB is far above any real draft
const MAX_USER_DRAFTS = 200;

const tableMissing = (e) =>
  !!e && (e.code === "ER_NO_SUCH_TABLE" || /no such table|doesn't exist/i.test(String(e.message || "")));

const fail = (res, e, where, msg) => {
  if (tableMissing(e)) {
    return res.status(503).json({
      success: false,
      code: "DRAFTS_NOT_SET_UP",
      message: "Drafts are not set up yet. Please run SQL HR1_hr_form_drafts.sql on the database.",
    });
  }
  console.error(`[hrDraft] ${where}:`, e);
  return res.status(500).json({ success: false, message: msg || "Something went wrong, please try again." });
};

const toInt = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

// Keep only plain values (text / numbers / true-false / null) and plain nested objects / arrays of
// them. Files (the profile photo) and functions are dropped: a draft cannot hold a file.
const sanitize = (value, depth = 0) => {
  if (value === null || value === undefined) return null;
  const t = typeof value;
  if (t === "string" || t === "boolean") return value;
  if (t === "number") return Number.isFinite(value) ? value : null;
  if (depth > 4) return undefined;
  if (Array.isArray(value)) return value.map((v) => sanitize(v, depth + 1)).filter((v) => v !== undefined);
  if (t === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const s = sanitize(v, depth + 1);
      if (s !== undefined) out[k] = s;
    }
    return out;
  }
  return undefined;
};

// -> { json, data } or { error }
const readForm = (form_data, { dropKeys = [] } = {}) => {
  if (!form_data || typeof form_data !== "object" || Array.isArray(form_data)) {
    return { error: "form_data must be an object with the form's fields" };
  }
  const data = sanitize(form_data) || {};
  for (const k of dropKeys) delete data[k];
  const json = JSON.stringify(data);
  if (Buffer.byteLength(json, "utf8") > MAX_DRAFT_BYTES) return { error: "The draft is too large to save" };
  return { json, data };
};

const hasAnyValue = (data) =>
  Object.values(data).some((v) => v !== null && v !== "" && v !== false && !(typeof v === "object" && !Object.keys(v).length));

const parseForm = (raw) => {
  try {
    const v = JSON.parse(raw || "{}");
    return v && typeof v === "object" ? v : {};
  } catch (_) {
    return {};
  }
};

const shape = (row, withForm = true) => {
  if (!row) return null;
  const out = {
    id: row.id,
    draft_type: row.draft_type,
    employee_id: row.employee_id,
    title: row.title,
    reference_no: row.reference_no,
    status: row.status,
    downloaded_at: row.downloaded_at,
    uploaded_at: row.uploaded_at,
    created_by: row.created_by,
    created_by_name: row.created_by_name || null,
    updated_by: row.updated_by,
    updated_by_name: row.updated_by_name || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  if (withForm) out.form_data = parseForm(row.form_data);
  return out;
};

const SELECT_DRAFT = `
  SELECT d.*, cu.name AS created_by_name, uu.name AS updated_by_name
  FROM hr_form_drafts d
  LEFT JOIN users cu ON cu.id = d.created_by
  LEFT JOIN users uu ON uu.id = d.updated_by`;

const findLetterDraft = async (draftType, employeeId) => {
  const [rows] = await db.query(`${SELECT_DRAFT} WHERE d.draft_type = ? AND d.employee_id = ? LIMIT 1`, [
    draftType,
    employeeId,
  ]);
  return rows[0] || null;
};

const letterParams = (req, res) => {
  const draftType = String(req.params.draft_type || "");
  const employeeId = toInt(req.params.employee_id);
  if (!LETTER_TYPES.includes(draftType)) {
    res.status(400).json({ success: false, message: "Invalid letter type" });
    return null;
  }
  if (!employeeId) {
    res.status(400).json({ success: false, message: "Valid employee_id is required" });
    return null;
  }
  return { draftType, employeeId };
};

/* ===================================================================== LETTER DRAFTS */

// GET /hr-drafts/letters/:draft_type/:employee_id  -> { data: draft | null }
exports.getLetterDraft = async (req, res) => {
  const p = letterParams(req, res);
  if (!p) return;
  try {
    const row = await findLetterDraft(p.draftType, p.employeeId);
    return res.json({ success: true, data: shape(row) });
  } catch (e) {
    return fail(res, e, "getLetterDraft", "Could not load the saved draft");
  }
};

// PUT /hr-drafts/letters/:draft_type/:employee_id   body { form_data, reference_no }
// Creates or updates the one draft for this employee + letter. Saving the same details again keeps
// the status (so "uploaded" stays uploaded); changed details set it back to "draft".
exports.saveLetterDraft = async (req, res) => {
  const p = letterParams(req, res);
  if (!p) return;
  const form = readForm(req.body?.form_data);
  if (form.error) return res.status(400).json({ success: false, message: form.error });
  const referenceNo = String(req.body?.reference_no || "").trim().slice(0, 100) || null;
  const userId = req.user?.id || null;
  try {
    const [emp] = await db.query(`SELECT id, name FROM users WHERE id = ? LIMIT 1`, [p.employeeId]);
    if (!emp.length) return res.status(404).json({ success: false, message: "Employee not found" });
    const title = emp[0].name || null;

    const existing = await findLetterDraft(p.draftType, p.employeeId);
    if (existing) {
      const same = existing.form_data === form.json;
      await db.query(
        `UPDATE hr_form_drafts
            SET form_data = ?, title = ?, reference_no = COALESCE(?, reference_no),
                status = ?, updated_by = ?, updated_at = NOW()
          WHERE id = ?`,
        [form.json, title, referenceNo, same ? existing.status : "draft", userId, existing.id]
      );
    } else {
      try {
        await db.query(
          `INSERT INTO hr_form_drafts
             (draft_type, employee_id, title, reference_no, form_data, status, created_by, updated_by)
           VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)`,
          [p.draftType, p.employeeId, title, referenceNo, form.json, userId, userId]
        );
      } catch (e) {
        // two saves at the same moment: the other one created the row, so update it
        if (e && (e.code === "ER_DUP_ENTRY" || /UNIQUE constraint/i.test(String(e.message)))) {
          await db.query(
            `UPDATE hr_form_drafts
                SET form_data = ?, title = ?, reference_no = COALESCE(?, reference_no),
                    status = 'draft', updated_by = ?, updated_at = NOW()
              WHERE draft_type = ? AND employee_id = ?`,
            [form.json, title, referenceNo, userId, p.draftType, p.employeeId]
          );
        } else {
          throw e;
        }
      }
    }
    const row = await findLetterDraft(p.draftType, p.employeeId);
    return res.json({ success: true, message: "Draft saved", data: shape(row) });
  } catch (e) {
    return fail(res, e, "saveLetterDraft", "Could not save the draft");
  }
};

// POST /hr-drafts/letters/:draft_type/:employee_id/downloaded
// Records that the PDF was downloaded. Never uploads anything.
exports.markLetterDownloaded = async (req, res) => {
  const p = letterParams(req, res);
  if (!p) return;
  try {
    const existing = await findLetterDraft(p.draftType, p.employeeId);
    if (!existing) return res.status(404).json({ success: false, message: "Save the draft first" });
    await db.query(
      `UPDATE hr_form_drafts
          SET downloaded_at = NOW(),
              status = CASE WHEN status = 'uploaded' THEN 'uploaded' ELSE 'downloaded' END
        WHERE id = ?`,
      [existing.id]
    );
    const row = await findLetterDraft(p.draftType, p.employeeId);
    return res.json({ success: true, data: shape(row) });
  } catch (e) {
    return fail(res, e, "markLetterDownloaded", "Could not update the draft");
  }
};

// DELETE /hr-drafts/letters/:draft_type/:employee_id
// Discards the saved details only. An uploaded letter in Verify Documents is not touched.
exports.deleteLetterDraft = async (req, res) => {
  const p = letterParams(req, res);
  if (!p) return;
  try {
    const [r] = await db.query(`DELETE FROM hr_form_drafts WHERE draft_type = ? AND employee_id = ?`, [
      p.draftType,
      p.employeeId,
    ]);
    const n = r?.affectedRows ?? r?.changes ?? 0;
    if (!n) return res.status(404).json({ success: false, message: "No saved draft found" });
    return res.json({ success: true, message: "Draft discarded" });
  } catch (e) {
    return fail(res, e, "deleteLetterDraft", "Could not discard the draft");
  }
};

// Called by uploadEmployeeLetter after the letter is stored in employee_documents.
// Never throws: a draft problem must not turn a successful upload into an error.
exports.markLetterUploaded = async (employeeId, documentType, referenceNo, userId = null) => {
  try {
    const id = toInt(employeeId);
    if (!id || !LETTER_TYPES.includes(documentType)) return false;
    await db.query(
      `UPDATE hr_form_drafts
          SET status = 'uploaded', uploaded_at = NOW(),
              reference_no = COALESCE(reference_no, ?),
              updated_by = COALESCE(?, updated_by)
        WHERE draft_type = ? AND employee_id = ?`,
      [referenceNo || null, userId, documentType, id]
    );
    return true;
  } catch (e) {
    if (!tableMissing(e)) console.error("[hrDraft] markLetterUploaded:", e);
    return false;
  }
};

// Reference numbers kept on drafts (used by the next-reference generator so that a draft's number is
// not given to another employee before the draft is uploaded). Returns [] when HR1 is not run yet.
exports.draftReference = async (employeeId, documentType) => {
  try {
    const [rows] = await db.query(
      `SELECT reference_no FROM hr_form_drafts WHERE draft_type = ? AND employee_id = ? LIMIT 1`,
      [documentType, employeeId]
    );
    const ref = rows[0]?.reference_no;
    return ref && String(ref).trim() ? String(ref).trim() : null;
  } catch (e) {
    if (!tableMissing(e)) console.error("[hrDraft] draftReference:", e);
    return null;
  }
};

exports.draftReferencesLike = async (likePrefix) => {
  try {
    const [rows] = await db.query(
      `SELECT reference_no FROM hr_form_drafts
        WHERE reference_no IS NOT NULL AND reference_no <> '' AND reference_no LIKE ?`,
      [likePrefix]
    );
    return rows.map((r) => r.reference_no);
  } catch (e) {
    if (!tableMissing(e)) console.error("[hrDraft] draftReferencesLike:", e);
    return [];
  }
};

/* ===================================================================== CREATE USER DRAFTS */

const userTitle = (data) =>
  String(data.name || data.email || data.contact_no || "Untitled draft").trim().slice(0, 255) || "Untitled draft";

const findUserDraft = async (id) => {
  const [rows] = await db.query(`${SELECT_DRAFT} WHERE d.id = ? AND d.draft_type = ? LIMIT 1`, [id, USER_DRAFT]);
  return rows[0] || null;
};

// GET /hr-drafts/create-user  -> list (no form details, only a short summary)
exports.listUserDrafts = async (req, res) => {
  try {
    const [rows] = await db.query(
      `${SELECT_DRAFT} WHERE d.draft_type = ? ORDER BY d.updated_at DESC, d.id DESC LIMIT ${MAX_USER_DRAFTS}`,
      [USER_DRAFT]
    );
    const data = rows.map((r) => {
      const f = parseForm(r.form_data);
      return {
        ...shape(r, false),
        summary: {
          name: f.name || "",
          email: f.email || "",
          contact_no: f.contact_no || "",
        },
      };
    });
    return res.json({ success: true, data });
  } catch (e) {
    return fail(res, e, "listUserDrafts", "Could not load saved drafts");
  }
};

// GET /hr-drafts/create-user/:id
exports.getUserDraft = async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ success: false, message: "Valid draft id is required" });
  try {
    const row = await findUserDraft(id);
    if (!row) return res.status(404).json({ success: false, message: "Draft not found" });
    return res.json({ success: true, data: shape(row) });
  } catch (e) {
    return fail(res, e, "getUserDraft", "Could not load the draft");
  }
};

// POST /hr-drafts/create-user   body { form_data }
exports.createUserDraft = async (req, res) => {
  const form = readForm(req.body?.form_data, { dropKeys: ["profile_image"] });
  if (form.error) return res.status(400).json({ success: false, message: form.error });
  if (!hasAnyValue(form.data)) {
    return res.status(400).json({ success: false, message: "Enter at least one detail before saving a draft" });
  }
  const userId = req.user?.id || null;
  try {
    const [r] = await db.query(
      `INSERT INTO hr_form_drafts (draft_type, employee_id, title, form_data, status, created_by, updated_by)
       VALUES (?, NULL, ?, ?, 'draft', ?, ?)`,
      [USER_DRAFT, userTitle(form.data), form.json, userId, userId]
    );
    const id = r?.insertId ?? r?.lastInsertRowid;
    const row = await findUserDraft(Number(id));
    return res.status(201).json({ success: true, message: "Draft saved", data: shape(row) });
  } catch (e) {
    return fail(res, e, "createUserDraft", "Could not save the draft");
  }
};

// PUT /hr-drafts/create-user/:id   body { form_data }
exports.updateUserDraft = async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ success: false, message: "Valid draft id is required" });
  const form = readForm(req.body?.form_data, { dropKeys: ["profile_image"] });
  if (form.error) return res.status(400).json({ success: false, message: form.error });
  if (!hasAnyValue(form.data)) {
    return res.status(400).json({ success: false, message: "Enter at least one detail before saving a draft" });
  }
  try {
    const existing = await findUserDraft(id);
    if (!existing) return res.status(404).json({ success: false, message: "Draft not found. It may have been used or discarded." });
    await db.query(
      `UPDATE hr_form_drafts SET form_data = ?, title = ?, updated_by = ?, updated_at = NOW() WHERE id = ?`,
      [form.json, userTitle(form.data), req.user?.id || null, id]
    );
    const row = await findUserDraft(id);
    return res.json({ success: true, message: "Draft saved", data: shape(row) });
  } catch (e) {
    return fail(res, e, "updateUserDraft", "Could not save the draft");
  }
};

// DELETE /hr-drafts/create-user/:id  (discard, or after the user is created)
exports.deleteUserDraft = async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ success: false, message: "Valid draft id is required" });
  try {
    const [r] = await db.query(`DELETE FROM hr_form_drafts WHERE id = ? AND draft_type = ?`, [id, USER_DRAFT]);
    const n = r?.affectedRows ?? r?.changes ?? 0;
    if (!n) return res.status(404).json({ success: false, message: "Draft not found" });
    return res.json({ success: true, message: "Draft removed" });
  } catch (e) {
    return fail(res, e, "deleteUserDraft", "Could not remove the draft");
  }
};

exports._test = { sanitize, readForm, hasAnyValue, LETTER_TYPES };

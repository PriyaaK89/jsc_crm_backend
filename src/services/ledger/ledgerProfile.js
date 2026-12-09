// NEW (stock-ledger) — distributor document checklist and profile completion, shared by the
// CRM (Create / Edit Ledger) and the APK (Party Details), so both always show the same figure.
//
// Requirements come from the profile_requirements table (configuration, not code). Each row:
//   kind         DOCUMENT | DETAIL
//   firm_types   NULL = every firm type, otherwise a comma list (proprietor,partner,...)
//   requirement  MANDATORY   counted in the percentage
//                CONDITIONAL counted unless marked "Not applicable" for this ledger
//                OPTIONAL    shown, never counted
//   rule         ALWAYS | GST_REGISTERED (applies only when the ledger is GST registered)
//   source_key   where the system can find it by itself (below); NULL = manual tick only
//
// Documents are AVAILABLE when the linked onboarding form already holds the file (nothing is
// copied or uploaded again) or when an authorised user ticks them. Details are AVAILABLE when
// the ledger field is filled. Percentage = available / counted, rounded down.
//
// Cheque photos: the onboarding form labels them only "Cheque Photos (Max 2)" (next to two
// "Security Cheque No." fields), so they are NOT treated as cancelled cheques automatically.
// An authorised user classifies each photo (Cancelled / Security / Other); only a photo
// classified Cancelled satisfies "Cancelled Cheque".
const { getPresignedUrl } = require("../../utils/fileUpload");

class ProfileError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const FIRM_TYPE_FROM_ONBOARDING = {
  proprietorship: "proprietor",
  partnership: "partner",
  private_limited: "private_limited",
  limited: "limited",
};
const FIRM_TYPE_LABEL = {
  proprietor: "Proprietorship",
  partner: "Partnership",
  private_limited: "Private Limited",
  limited: "Limited Company",
};
const CHEQUE_TYPES = ["CANCELLED", "SECURITY", "OTHER"];

const filled = (v) => v !== undefined && v !== null && String(v).trim() !== "";

// ---------------------------------------------------------------- data
const loadRequirements = async (conn) => {
  const [rows] = await conn.query(
    `SELECT code, label, kind, firm_types, requirement, rule, source_key, sort_order
     FROM profile_requirements WHERE is_active = 1 ORDER BY sort_order, id`,
  );
  return rows;
};

const loadContext = async (conn, ledgerId) => {
  const [[ledger]] = await conn.query(
    `SELECT l.id, l.ledger_name, l.gst_no, l.pan_no, l.distributor_id, l.distributor_linked_at,
            l.ledger_status
     FROM ledgers l WHERE l.id = ?`,
    [ledgerId],
  );
  if (!ledger) return null;
  const [[lod]] = await conn.query(`SELECT * FROM ledger_other_details WHERE ledger_id = ?`, [ledgerId]);
  const [[bank]] = await conn.query(
    `SELECT account_number, ifsc_code, bank_name FROM ledger_bank_details WHERE ledger_id = ? ORDER BY id DESC LIMIT 1`,
    [ledgerId],
  ).catch(() => [[null]]);
  const [checklist] = await conn.query(
    `SELECT doc_code, status, remarks, updated_by, updated_at FROM ledger_document_checklist WHERE ledger_id = ?`,
    [ledgerId],
  );

  let distributor = null;
  let docs = null;
  let partners = [];
  let chequeTypes = {};
  if (ledger.distributor_id) {
    const [[d]] = await conn.query(
      `SELECT id, firm_name, firm_type, gst_number, firm_email, contact_number FROM distributors WHERE id = ?`,
      [ledger.distributor_id],
    );
    distributor = d || null;
    if (distributor) {
      const [[dd]] = await conn.query(
        `SELECT * FROM distributor_documents WHERE distributor_id = ? ORDER BY id DESC LIMIT 1`,
        [distributor.id],
      );
      docs = dd || null;
      const [p] = await conn.query(
        `SELECT id, name, role, photo FROM distributor_partner_details WHERE distributor_id = ? ORDER BY id`,
        [distributor.id],
      );
      partners = p;
      const [ct] = await conn.query(
        `SELECT slot, cheque_type FROM distributor_cheque_classification WHERE distributor_id = ?`,
        [distributor.id],
      );
      chequeTypes = Object.fromEntries(ct.map((r) => [Number(r.slot), r.cheque_type]));
    }
  }
  return { ledger, lod: lod || {}, bank: bank || null, checklist, distributor, docs, partners, chequeTypes };
};

const firmTypeOf = (ctx) => {
  if (filled(ctx.lod.firm_type)) return ctx.lod.firm_type;
  if (ctx.distributor && ctx.distributor.firm_type) return FIRM_TYPE_FROM_ONBOARDING[ctx.distributor.firm_type] || null;
  return null;
};

const gstRegistered = (ctx) =>
  filled(ctx.ledger.gst_no)
  || ["Regular", "Composition"].includes(ctx.lod.firm_gstn_type)
  || (ctx.distributor && filled(ctx.distributor.gst_number));

// onboarding files for a source key: [{ label, path }]
const filesFor = (ctx, key) => {
  const d = ctx.docs || {};
  const one = (label, path) => (filled(path) ? [{ label, path }] : []);
  switch (key) {
    case "DOC_PAN_PHOTO": return one("PAN card", d.pan_photo);
    case "DOC_AADHAAR": return [...one("Aadhaar front", d.aadhar_front), ...one("Aadhaar back", d.aadhar_back)];
    case "DOC_OWNER_PHOTO":
      return ctx.partners
        .filter((p) => ["owner", "partner", "director"].includes(p.role) && filled(p.photo))
        .map((p) => ({ label: `Photo - ${p.name || p.role}`, path: p.photo }));
    case "DOC_GST_FILE": return one("GST certificate", d.gst_file);
    case "DOC_LETTER_HEAD": return one("Letterhead", d.letter_head);
    case "DOC_SEED_LICENSE": return one("Seed licence", d.seed_license);
    case "DOC_FERTILIZER_LICENSE": return one("Fertilizer licence", d.fertilizer_license);
    case "DOC_PESTICIDE_LICENSE": return one("Pesticide licence", d.pesticide_license);
    case "DOC_PROPRIETORSHIP_DEED": return one("Proprietorship deed", d.proprietorship_deed);
    case "DOC_PARTNERSHIP_DEED": return one("Partnership deed", d.partnership_deed);
    case "DOC_AUTHORITY_LETTER": return one("Authority letter", d.authority_letter);
    case "DOC_MOA": return one("MoA", d.moa);
    case "DOC_BANK_DIARY": return one("Bank diary", d.bank_diary);
    case "DOC_SHOP_IMAGES":
      return [1, 2, 3, 4].flatMap((i) => one(`Shop photo ${i}`, d[`shop_image_${i}`]));
    case "DOC_CANCELLED_CHEQUE":
      return [1, 2].flatMap((i) => (ctx.chequeTypes[i] === "CANCELLED" ? one(`Cheque photo ${i}`, d[`cheque_photo_${i}`]) : []));
    default: return [];
  }
};

// value of a ledger detail for a source key
const detailFor = (ctx, key) => {
  const l = ctx.lod;
  switch (key) {
    case "LOD_FIRM_TYPE": return firmTypeOf(ctx) ? FIRM_TYPE_LABEL[firmTypeOf(ctx)] || firmTypeOf(ctx) : null;
    case "LOD_FIRM_EMAIL": return l.firm_email;
    case "LOD_CONTACT": return l.contact;
    case "LOD_FULL_ADDRESS":
      return filled(l.address) && filled(l.state) && filled(l.district) && filled(l.pincode)
        ? [l.address, l.tehsil, l.district, l.state, l.pincode].filter(filled).join(", ")
        : null;
    case "LOD_BANK_ACCOUNT":
      if (filled(l.bank_acc_number)) return [l.bank_name, l.bank_acc_number].filter(filled).join(" - ");
      return ctx.bank && filled(ctx.bank.account_number) ? [ctx.bank.bank_name, ctx.bank.account_number].filter(filled).join(" - ") : null;
    case "LOD_BANK_IFSC": return filled(l.bank_ifsc) ? l.bank_ifsc : ctx.bank && ctx.bank.ifsc_code;
    case "LOD_SECURITY_CHEQUE": return [l.security_cheque_no1, l.security_cheque_no2].filter(filled).join(", ") || null;
    case "LOD_TRANSPORT_1": return l.transport_name;
    case "LOD_TRANSPORT_2": return l.transport_name_2;
    default: return null;
  }
};

// ---------------------------------------------------------------- evaluation
const evaluate = (ctx, requirements) => {
  const firmType = firmTypeOf(ctx);
  const manual = Object.fromEntries(ctx.checklist.map((c) => [c.doc_code, c]));
  // the cancelled-cheque row also finds photos classified as cancelled
  const keyOf = (r) => (r.code === "CANCELLED_CHEQUE" && !r.source_key ? "DOC_CANCELLED_CHEQUE" : r.source_key);

  const items = requirements.map((r) => {
    const types = r.firm_types ? r.firm_types.split(",").map((s) => s.trim()).filter(Boolean) : null;
    let applicable = true;
    let reason = null;
    if (types) {
      if (!firmType) {
        applicable = false;
        reason = "Depends on firm type (firm type not set)";
      } else if (!types.includes(firmType)) {
        applicable = false;
        reason = `Not required for ${FIRM_TYPE_LABEL[firmType] || firmType}`;
      }
    }
    if (applicable && r.rule === "GST_REGISTERED" && !gstRegistered(ctx)) {
      applicable = false;
      reason = "Not GST registered";
    }

    const m = manual[r.code];
    let status;
    let source = null;
    let value = null;
    let files = [];
    if (r.kind === "DETAIL") {
      value = detailFor(ctx, r.source_key);
      status = filled(value) ? "AVAILABLE" : "PENDING";
      source = filled(value) ? "LEDGER" : null;
    } else {
      files = filesFor(ctx, keyOf(r));
      if (files.length) {
        status = "AVAILABLE";
        source = "ONBOARDING";
      } else if (m && m.status === "AVAILABLE") {
        status = "AVAILABLE";
        source = "MANUAL";
      } else if (m && m.status === "NOT_APPLICABLE" && r.requirement !== "MANDATORY") {
        status = "NOT_APPLICABLE";
        source = "MANUAL";
        reason = reason || "Marked not applicable";
      } else {
        status = "PENDING";
      }
    }
    if (!applicable) status = "NOT_APPLICABLE";
    const counted = applicable && status !== "NOT_APPLICABLE" && r.requirement !== "OPTIONAL";

    return {
      code: r.code,
      label: r.label,
      kind: r.kind,
      requirement: r.requirement,
      status,
      source,
      counted,
      reason,
      value: r.kind === "DETAIL" ? value || null : undefined,
      remarks: m ? m.remarks || null : null,
      can_mark_not_applicable: r.kind === "DOCUMENT" && r.requirement !== "MANDATORY" && applicable,
      files,
    };
  });

  const counted = items.filter((i) => i.counted);
  const done = counted.filter((i) => i.status === "AVAILABLE");
  const percent = counted.length ? Math.floor((done.length / counted.length) * 100) : 100;

  // cheque photos on the onboarding form, with their classification
  const d = ctx.docs || {};
  const chequePhotos = [1, 2]
    .filter((i) => filled(d[`cheque_photo_${i}`]))
    .map((i) => ({ slot: i, label: `Cheque photo ${i}`, path: d[`cheque_photo_${i}`], cheque_type: ctx.chequeTypes[i] || null }));

  return {
    ledger_id: Number(ctx.ledger.id),
    ledger_name: ctx.ledger.ledger_name,
    firm_type: firmType,
    firm_type_label: firmType ? FIRM_TYPE_LABEL[firmType] || firmType : null,
    gst_registered: !!gstRegistered(ctx),
    completion_percent: percent,
    counted_total: counted.length,
    available_count: done.length,
    pending_count: counted.length - done.length,
    items,
    available: items.filter((i) => i.status === "AVAILABLE" && i.requirement !== "OPTIONAL"),
    pending: items.filter((i) => i.counted && i.status === "PENDING"),
    not_applicable: items.filter((i) => i.status === "NOT_APPLICABLE"),
    optional: items.filter((i) => i.requirement === "OPTIONAL"),
    cheque_photos: chequePhotos,
    cheque_details_changed: Number(ctx.lod.cheque_details_changed) === 1,
    cheque_details_changed_at: ctx.lod.cheque_details_changed_at || null,
    cheque_details_changed_remarks: ctx.lod.cheque_details_changed_remarks || null,
    onboarding: ctx.distributor
      ? { distributor_id: Number(ctx.distributor.id), firm_name: ctx.distributor.firm_name, linked_at: ctx.ledger.distributor_linked_at }
      : null,
  };
};

const signFiles = async (profile) => {
  const sign = async (f) => {
    try {
      return { label: f.label, url: await getPresignedUrl(f.path, 15 * 60) };
    } catch (e) {
      return { label: f.label, url: null };
    }
  };
  for (const item of profile.items) item.files = await Promise.all(item.files.map(sign));
  profile.cheque_photos = await Promise.all(
    profile.cheque_photos.map(async (c) => ({ slot: c.slot, label: c.label, cheque_type: c.cheque_type, url: (await sign(c)).url })),
  );
  // the filtered lists share the item objects, so they are signed too
  return profile;
};

const getProfile = async (conn, ledgerId, { withUrls = true } = {}) => {
  const ctx = await loadContext(conn, ledgerId);
  if (!ctx) return null;
  const profile = evaluate(ctx, await loadRequirements(conn));
  if (withUrls) await signFiles(profile);
  else {
    for (const item of profile.items) item.files = item.files.map((f) => ({ label: f.label }));
    profile.cheque_photos = profile.cheque_photos.map((c) => ({ slot: c.slot, label: c.label, cheque_type: c.cheque_type }));
  }
  return profile;
};

// short form for lists and the APK party details header
const completionOf = async (conn, ledgerId) => {
  const p = await getProfile(conn, ledgerId, { withUrls: false });
  return p ? { completion_percent: p.completion_percent, pending_count: p.pending_count } : null;
};

// ---------------------------------------------------------------- changes
// entries: [{ doc_code, status: AVAILABLE | PENDING | NOT_APPLICABLE, remarks }]
const saveChecklist = async (conn, ledgerId, entries, userId) => {
  if (!Array.isArray(entries)) throw new ProfileError(400, "document_checklist must be a list", "INVALID_CHECKLIST");
  const reqs = Object.fromEntries((await loadRequirements(conn)).map((r) => [r.code, r]));
  let saved = 0;
  for (const e of entries) {
    const code = String((e && e.doc_code) || "").trim().toUpperCase();
    const r = reqs[code];
    if (!r) throw new ProfileError(400, `Unknown document: ${code || "(empty)"}`, "INVALID_DOCUMENT");
    if (r.kind !== "DOCUMENT") continue; // details come from the ledger fields
    let status = String((e && e.status) || "").trim().toUpperCase();
    if (e && e.is_available !== undefined && !status) status = e.is_available ? "AVAILABLE" : "PENDING";
    if (!["AVAILABLE", "PENDING", "NOT_APPLICABLE"].includes(status)) {
      throw new ProfileError(400, `Invalid status for ${r.label}`, "INVALID_STATUS");
    }
    if (status === "NOT_APPLICABLE" && r.requirement === "MANDATORY") {
      throw new ProfileError(400, `${r.label} is mandatory and cannot be marked not applicable`, "NOT_APPLICABLE_REFUSED");
    }
    const remarks = e && filled(e.remarks) ? String(e.remarks).trim().slice(0, 255) : null;
    await conn.query(
      `INSERT INTO ledger_document_checklist (ledger_id, doc_code, status, remarks, updated_by)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE status = VALUES(status), remarks = VALUES(remarks), updated_by = VALUES(updated_by)`,
      [ledgerId, code, status, remarks, userId || null],
    );
    saved += 1;
  }
  return saved;
};

const setChequeDetailsChanged = async (conn, ledgerId, { changed, remarks }) => {
  const on = changed === true || changed === 1 || changed === "1" || changed === "true";
  await conn.query(
    `UPDATE ledger_other_details
     SET cheque_details_changed = ?,
         cheque_details_changed_at = CASE WHEN ? = 1 AND cheque_details_changed = 0 THEN NOW()
                                          WHEN ? = 0 THEN NULL ELSE cheque_details_changed_at END,
         cheque_details_changed_remarks = ?
     WHERE ledger_id = ?`,
    [on ? 1 : 0, on ? 1 : 0, on ? 1 : 0, on && filled(remarks) ? String(remarks).trim().slice(0, 255) : null, ledgerId],
  );
};

const classifyCheque = async (conn, { distributorId, slot, chequeType, userId }) => {
  const s = Number(slot);
  if (![1, 2].includes(s)) throw new ProfileError(400, "Cheque photo slot must be 1 or 2", "INVALID_SLOT");
  const t = chequeType === null || chequeType === "" ? null : String(chequeType).trim().toUpperCase();
  if (t !== null && !CHEQUE_TYPES.includes(t)) throw new ProfileError(400, "Cheque type must be Cancelled, Security or Other", "INVALID_CHEQUE_TYPE");
  if (t === null) {
    await conn.query(`DELETE FROM distributor_cheque_classification WHERE distributor_id = ? AND slot = ?`, [distributorId, s]);
    return null;
  }
  await conn.query(
    `INSERT INTO distributor_cheque_classification (distributor_id, slot, cheque_type, classified_by)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE cheque_type = VALUES(cheque_type), classified_by = VALUES(classified_by), classified_at = NOW()`,
    [distributorId, s, t, userId || null],
  );
  return t;
};

// ---------------------------------------------------------------- onboarding link
// Suggested onboarding forms for a ledger: GST, PAN and mobile matches (never linked automatically)
const suggestions = async (conn, ledgerId) => {
  const [[l]] = await conn.query(
    `SELECT l.id, l.gst_no, l.pan_no, lod.firm_pan, lod.contact
     FROM ledgers l LEFT JOIN ledger_other_details lod ON lod.ledger_id = l.id WHERE l.id = ?`,
    [ledgerId],
  );
  if (!l) return [];
  const gst = filled(l.gst_no) ? String(l.gst_no).trim().toUpperCase() : null;
  const pan = filled(l.firm_pan) ? String(l.firm_pan).trim().toUpperCase() : filled(l.pan_no) ? String(l.pan_no).trim().toUpperCase() : null;
  const mobile = filled(l.contact) ? String(l.contact).replace(/\D/g, "").slice(-10) : null;
  if (!gst && !pan && !mobile) return [];

  const [rows] = await conn.query(
    `SELECT d.id, d.firm_name, d.customer_name, d.gst_number, d.firm_pan, d.contact_number, d.district, d.created_at,
            (SELECT l2.id FROM ledgers l2 WHERE l2.distributor_id = d.id LIMIT 1) AS linked_ledger_id,
            (SELECT l2.ledger_name FROM ledgers l2 WHERE l2.distributor_id = d.id LIMIT 1) AS linked_ledger_name
     FROM distributors d
     WHERE (? IS NOT NULL AND UPPER(TRIM(d.gst_number)) = ?)
        OR (? IS NOT NULL AND UPPER(TRIM(d.firm_pan)) = ?)
        OR (? IS NOT NULL AND RIGHT(REPLACE(REPLACE(REPLACE(TRIM(d.contact_number), ' ', ''), '-', ''), '+', ''), 10) = ?)
     ORDER BY d.id DESC`,
    [gst, gst, pan, pan, mobile, mobile],
  );
  return rows.map((d) => {
    const matched = [];
    if (gst && String(d.gst_number || "").trim().toUpperCase() === gst) matched.push("GST");
    if (pan && String(d.firm_pan || "").trim().toUpperCase() === pan) matched.push("PAN");
    if (mobile && String(d.contact_number || "").replace(/\D/g, "").slice(-10) === mobile) matched.push("MOBILE");
    return {
      distributor_id: Number(d.id),
      firm_name: d.firm_name,
      customer_name: d.customer_name,
      gst_number: d.gst_number,
      district: d.district,
      created_at: d.created_at,
      matched_by: matched,
      linked_ledger_id: d.linked_ledger_id ? Number(d.linked_ledger_id) : null,
      linked_ledger_name: d.linked_ledger_name || null,
      selectable: !d.linked_ledger_id || Number(d.linked_ledger_id) === Number(ledgerId),
    };
  });
};

// link (distributorId) or unlink (null); logged in ledger_distributor_link_history
const setLink = async (conn, { ledgerId, distributorId, userId, remarks }) => {
  const [[l]] = await conn.query(`SELECT id, distributor_id FROM ledgers WHERE id = ? FOR UPDATE`, [ledgerId]);
  if (!l) throw new ProfileError(404, "Ledger not found", "LEDGER_NOT_FOUND");
  const next = distributorId === null || distributorId === "" || distributorId === undefined ? null : Number(distributorId);
  if (next !== null) {
    if (!Number.isInteger(next) || next <= 0) throw new ProfileError(400, "Invalid onboarding form", "INVALID_DISTRIBUTOR");
    const [[d]] = await conn.query(`SELECT id FROM distributors WHERE id = ?`, [next]);
    if (!d) throw new ProfileError(404, "Onboarding form not found", "DISTRIBUTOR_NOT_FOUND");
    const [[other]] = await conn.query(
      `SELECT id, ledger_name FROM ledgers WHERE distributor_id = ? AND id <> ? FOR UPDATE`,
      [next, ledgerId],
    );
    if (other) {
      throw new ProfileError(409, `This onboarding form is already linked to ledger "${other.ledger_name}"`, "DISTRIBUTOR_ALREADY_LINKED");
    }
  }
  const prev = l.distributor_id ? Number(l.distributor_id) : null;
  if (prev === next) return { changed: false, distributor_id: next };
  if (prev !== null && next !== null && !filled(remarks)) {
    throw new ProfileError(400, "Please enter the reason for changing the linked onboarding form", "REMARKS_REQUIRED");
  }
  await conn.query(
    `UPDATE ledgers SET distributor_id = ?, distributor_linked_by = ?, distributor_linked_at = ? WHERE id = ?`,
    [next, next ? userId || null : null, next ? new Date() : null, ledgerId],
  );
  await conn.query(
    `INSERT INTO ledger_distributor_link_history (ledger_id, from_distributor_id, to_distributor_id, remarks, changed_by)
     VALUES (?, ?, ?, ?, ?)`,
    [ledgerId, prev, next, filled(remarks) ? String(remarks).trim().slice(0, 255) : null, userId || null],
  );
  return { changed: true, distributor_id: next };
};

module.exports = {
  ProfileError,
  CHEQUE_TYPES,
  FIRM_TYPE_LABEL,
  loadRequirements,
  loadContext,
  evaluate,
  getProfile,
  completionOf,
  saveChecklist,
  setChequeDetailsChanged,
  classifyCheque,
  suggestions,
  setLink,
};

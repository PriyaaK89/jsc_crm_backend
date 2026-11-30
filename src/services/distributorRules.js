// NEW — distributor onboarding rules (APK + React):
//  1. Firm-type documents (mandatory before a distributor can be created)
//       proprietorship  -> Proprietorship Deed
//       partnership     -> Partnership Deed
//       private_limited -> MOA + Commencement Certificate (CC)
//       limited         -> MOA + Commencement Certificate (CC)
//  2. Duplicate prevention on Mobile Number + GST Number.
//       Mobile: spaces, '-', '+', '(' and ')' removed, last 10 digits.
//       GST:    trimmed, upper case; an empty GST is the value '' (so two firms without
//               GST and with the same mobile number are the same combination).
//     The SAME normalisation is used by the generated columns of migration
//     04_crm9_schema.sql (dup_mobile / dup_gst), so the app check and the optional
//     unique index always agree.
const crypto = require("crypto");

const FIRM_TYPES = ["proprietorship", "partnership", "private_limited", "limited"];

const FIRM_DOCS = {
  proprietorship: [{ field: "proprietorship_deed", label: "Proprietorship Deed" }],
  partnership: [{ field: "partnership_deed", label: "Partnership Deed" }],
  private_limited: [
    { field: "moa", label: "MOA (Memorandum of Association)" },
    { field: "commencement_certificate", label: "Commencement Certificate (CC)" },
  ],
  limited: [
    { field: "moa", label: "MOA (Memorandum of Association)" },
    { field: "commencement_certificate", label: "Commencement Certificate (CC)" },
  ],
};

// every firm document field (upload field name = distributor_documents column)
const FIRM_DOC_FIELDS = ["proprietorship_deed", "partnership_deed", "moa", "commencement_certificate"];

class RuleError extends Error {
  constructor(status, message, code, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

/** required document list of a firm type ([] for an unknown type) */
const requiredDocs = (firmType) => FIRM_DOCS[String(firmType || "").toLowerCase()] || [];

/** throws RuleError(400, MISSING_FIRM_DOCUMENTS) when a required document was not uploaded */
const assertFirmDocuments = (firmType, files = {}) => {
  const missing = requiredDocs(firmType).filter((d) => !(files[d.field] && files[d.field][0]));
  if (missing.length) {
    throw new RuleError(
      400,
      `Please upload ${missing.map((m) => m.label).join(" and ")} for a ${String(firmType).replace("_", " ")} firm.`,
      "MISSING_FIRM_DOCUMENTS",
      { missing_documents: missing.map((m) => m.field) },
    );
  }
};

const normalizeMobile = (v) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim().replace(/[\s\-+()]/g, "");
  if (!s) return null;
  return s.slice(-10);
};

const normalizeGst = (v) => String(v === undefined || v === null ? "" : v).trim().toUpperCase();

// SQL expressions identical to the generated columns (migration 04)
const SQL_MOBILE = `RIGHT(NULLIF(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(d.contact_number), ' ', ''), '-', ''), '+', ''), '(', ''), ')', ''), ''), 10)`;
const SQL_GST = `UPPER(TRIM(COALESCE(d.gst_number, '')))`;

/** existing distributor with the same Mobile + GST combination, or null */
const findDuplicate = async (conn, { mobile, gst, excludeId = null }) => {
  const m = normalizeMobile(mobile);
  if (!m) return null; // no mobile number -> nothing to compare
  const g = normalizeGst(gst);
  const params = [m, g];
  let extra = "";
  if (excludeId) {
    extra = " AND d.id <> ?";
    params.push(Number(excludeId));
  }
  const [rows] = await conn.query(
    `SELECT d.id, d.firm_name, d.customer_name, d.contact_number, d.gst_number, d.created_by_name
     FROM distributors d
     WHERE ${SQL_MOBILE} = ? AND ${SQL_GST} = ?${extra}
     ORDER BY d.id ASC
     LIMIT 1`,
    params,
  );
  return rows[0] || null;
};

const duplicateMessage = (dup, mobile, gst) => {
  const g = normalizeGst(gst);
  const name = dup.firm_name || dup.customer_name || `ID ${dup.id}`;
  return (
    `A distributor with Mobile ${normalizeMobile(mobile)} and ` +
    `${g ? `GST ${g}` : "no GST number"} already exists: ${name} (Distributor ID ${dup.id}` +
    `${dup.created_by_name ? `, onboarded by ${dup.created_by_name}` : ""}). ` +
    "The same Mobile Number + GST Number combination cannot be used again."
  );
};

/** throws RuleError(409, DUPLICATE_DISTRIBUTOR) when the combination already exists */
const assertNotDuplicate = async (conn, { mobile, gst, excludeId = null }) => {
  const dup = await findDuplicate(conn, { mobile, gst, excludeId });
  if (dup) {
    throw new RuleError(409, duplicateMessage(dup, mobile, gst), "DUPLICATE_DISTRIBUTOR", {
      duplicate_of: { id: dup.id, firm_name: dup.firm_name, customer_name: dup.customer_name },
    });
  }
};

/** MySQL named-lock name (max 64 chars) for one Mobile + GST combination */
const lockName = (mobile, gst) => {
  const key = `${normalizeMobile(mobile) || ""}|${normalizeGst(gst)}`;
  return `dist_dup_${crypto.createHash("sha1").update(key).digest("hex")}`;
};

/** the unique index (if it was created) refused the row */
const isDuplicateKeyError = (err) =>
  !!err && (err.code === "ER_DUP_ENTRY" || err.errno === 1062) &&
  String(err.sqlMessage || err.message || "").includes("uq_distributors_mobile_gst");

module.exports = {
  FIRM_TYPES,
  FIRM_DOCS,
  FIRM_DOC_FIELDS,
  RuleError,
  requiredDocs,
  assertFirmDocuments,
  normalizeMobile,
  normalizeGst,
  findDuplicate,
  assertNotDuplicate,
  duplicateMessage,
  lockName,
  isDuplicateKeyError,
  SQL_MOBILE,
  SQL_GST,
};

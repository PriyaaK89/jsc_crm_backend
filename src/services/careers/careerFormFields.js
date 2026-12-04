// services/careers/careerFormFields.js
// Extra application fields. The form depends on the department of the job.

const MARKETING = "MARKETING";
const OTHER = "OTHER";
const MARKETING_DEPT = /market/i; // to include Sales too: /market|sales/i

const QUALIFICATIONS = [
  "10th", "12th", "ITI / Diploma", "Graduate", "B.Sc Agriculture", "M.Sc Agriculture",
  "MBA", "MCA", "Post Graduate", "Other",
];
const NOTICE = ["Immediate", "15 days", "30 days", "60 days", "90 days"];

const REQ = "required";
const OPT = "optional";

// m = rule for marketing, o = rule for other departments (missing = not asked)
const FIELDS = [
  { key: "address", label: "Address", max: 500, m: REQ, o: REQ },
  { key: "highest_qualification", label: "Highest qualification", options: QUALIFICATIONS, m: REQ, o: REQ },
  { key: "total_experience", label: "Years of experience", max: 50, o: REQ },
  { key: "skills", label: "Skills", max: 1000, o: REQ },
  { key: "field_experience", label: "Field experience", max: 100, m: REQ },
  { key: "working_area", label: "Working area", max: 255, m: REQ },
  { key: "last_company", label: "Current / last company", max: 150, m: REQ, o: OPT },
  { key: "last_designation", label: "Current / last designation", max: 120, m: REQ, o: OPT },
  { key: "current_ctc", label: "Current / last CTC", max: 50, m: REQ, o: REQ },
  { key: "expected_ctc", label: "Expected CTC", max: 50, m: REQ, o: REQ },
  { key: "notice_period", label: "Notice period", options: NOTICE, m: REQ, o: OPT },
  { key: "industry_experience", label: "Seed / agri-input industry experience", bool: true, m: OPT },
  { key: "industry_experience_years", label: "Years in seed / agri-input industry", max: 50, m: OPT },
  { key: "last_year_target", label: "Last year sales target", max: 150, m: OPT },
  { key: "last_year_achieved", label: "Last year achieved sales", max: 150, m: OPT },
  { key: "crops_products", label: "Crops / products sold", max: 1000, m: OPT },
  { key: "willing_to_relocate", label: "Willing to relocate / travel", bool: true, m: REQ },
  { key: "preferred_location", label: "Preferred work location", max: 150, m: OPT },
  { key: "two_wheeler_licence", label: "Two-wheeler and driving licence", bool: true, m: OPT },
  { key: "reason_for_leaving", label: "Reason for leaving", max: 1000, m: OPT },
];

const COLUMNS = ["profile_type", ...FIELDS.map((f) => f.key)];

// job = row from J.getPublic(), or null for a General Application
const profileFor = (job, requestedType) => {
  if (job) return MARKETING_DEPT.test(job.department || "") ? MARKETING : OTHER;
  const t = String(requestedType || "").toUpperCase();
  return t === MARKETING || t === OTHER ? t : null;
};

const validateExtra = (body, profile) => {
  const values = { profile_type: profile };
  const errors = {};
  if (!profile) {
    errors.applicant_type = "Please select the department";
    return { values, errors };
  }
  for (const f of FIELDS) {
    const rule = profile === MARKETING ? f.m : f.o;
    const raw = typeof body[f.key] === "string" ? body[f.key].trim() : "";
    values[f.key] = null;
    if (!rule) continue; // not part of this form: ignored
    if (!raw) {
      if (rule === REQ) errors[f.key] = `${f.label} is required`;
      continue;
    }
    if (f.bool) {
      if (raw !== "yes" && raw !== "no") errors[f.key] = "Select Yes or No";
      else values[f.key] = raw === "yes" ? 1 : 0;
    } else if (f.options && !f.options.includes(raw)) {
      errors[f.key] = `Select a valid ${f.label.toLowerCase()}`;
    } else if (f.max && raw.length > f.max) {
      errors[f.key] = `${f.label} can be at most ${f.max} characters`;
    } else {
      values[f.key] = raw;
    }
  }
  if (values.industry_experience !== 1) values.industry_experience_years = null;
  return { values, errors };
};

// for CRM responses: raw values + a ready-to-show [{ key, label, value }] list
const toResponse = (row) => {
  const out = { profile_type: row.profile_type || null };
  const details = [];
  for (const f of FIELDS) {
    let v = row[f.key];
    if (v === undefined || v === null || v === "") {
      out[f.key] = null;
      continue;
    }
    if (f.bool) v = Number(v) === 1;
    out[f.key] = v;
    details.push({ key: f.key, label: f.label, value: f.bool ? (v ? "Yes" : "No") : v });
  }
  out.details = details;
  return out;
};

module.exports = { MARKETING, OTHER, FIELDS, COLUMNS, profileFor, validateExtra, toResponse };
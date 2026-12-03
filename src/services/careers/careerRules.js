// NEW (careers) — Career & Recruitment rules: statuses, validation, resume file checks and the
// per-IP limit of the public apply form. No database or MinIO access here.

class CareerError extends Error {
  constructor(status, message, code = null, extra = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

// ------------------------------------------------------------------ permissions
const PERM = {
  VIEW_JOBS: "VIEW_JOB_OPENINGS",
  MANAGE_JOBS: "MANAGE_JOB_OPENINGS",
  DELETE_JOBS: "DELETE_JOB_OPENINGS",
  VIEW_APPS: "VIEW_JOB_APPLICATIONS",
  MANAGE_APPS: "MANAGE_JOB_APPLICATIONS",
};

// ------------------------------------------------------------------ job openings
const JOB_STATUS = { DRAFT: "DRAFT", PUBLISHED: "PUBLISHED", CLOSED: "CLOSED" };
const JOB_STATUS_LABEL = { DRAFT: "Draft", PUBLISHED: "Published", CLOSED: "Closed" };

const JOB_TYPES = {
  FULL_TIME: "Full Time",
  PART_TIME: "Part Time",
  CONTRACT: "Contract",
  INTERNSHIP: "Internship",
  TEMPORARY: "Temporary",
};

// ------------------------------------------------------------------ applications
const APP_STATUS = {
  NEW: "NEW",
  UNDER_REVIEW: "UNDER_REVIEW",
  SHORTLISTED: "SHORTLISTED",
  INTERVIEW_SCHEDULED: "INTERVIEW_SCHEDULED",
  SELECTED: "SELECTED",
  REJECTED: "REJECTED",
};
const APP_STATUS_LABEL = {
  NEW: "New",
  UNDER_REVIEW: "Under Review",
  SHORTLISTED: "Shortlisted",
  INTERVIEW_SCHEDULED: "Interview Scheduled",
  SELECTED: "Selected",
  REJECTED: "Rejected",
};

const GENERAL_LABEL = "General Application";
const DUPLICATE_DAYS = 30;
const NOTIFY_TYPE = "CAREER_APPLICATION_NEW";

// ------------------------------------------------------------------ settings
const envInt = (name, def, min, max) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= min && n <= max ? n : def;
};
const resumeMaxBytes = () => envInt("CAREER_RESUME_MAX_MB", 5, 1, 20) * 1024 * 1024;
const applyPerHour = () => envInt("CAREER_APPLY_PER_HOUR", 10, 1, 1000);

// ------------------------------------------------------------------ small helpers
const clean = (v) => (v === null || v === undefined ? "" : String(v).trim());
const cleanOrNull = (v) => {
  const s = clean(v);
  return s === "" ? null : s;
};
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (s) => {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
const idOf = (v, what = "id") => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new CareerError(400, `Invalid ${what}`);
  return n;
};
const ymd = (v) => (v ? String(v).slice(0, 10) : null);

// ------------------------------------------------------------------ job payload
// returns { values, errors } ; errors = { field: message }
const validateJob = (body = {}) => {
  const errors = {};
  const title = clean(body.title);
  const location = clean(body.location);
  const description = clean(body.description);
  const jobType = clean(body.job_type || "FULL_TIME").toUpperCase();
  const vacancies = body.vacancies === undefined || body.vacancies === null || body.vacancies === ""
    ? 1
    : Number(body.vacancies);
  const deadline = cleanOrNull(body.application_deadline);
  const rawDept = body.department_id;
  const departmentId = rawDept === undefined || rawDept === null || rawDept === "" ? null : Number(rawDept);

  if (title.length < 3) errors.title = "Job title is required (at least 3 characters)";
  else if (title.length > 150) errors.title = "Job title can be at most 150 characters";
  if (!location) errors.location = "Location is required";
  else if (location.length > 150) errors.location = "Location can be at most 150 characters";
  if (description.length < 10) errors.description = "Job description is required (at least 10 characters)";
  else if (description.length > 20000) errors.description = "Job description is too long";
  if (!JOB_TYPES[jobType]) errors.job_type = "Select a valid job type";
  if (!Number.isInteger(vacancies) || vacancies < 1 || vacancies > 999) errors.vacancies = "Vacancies must be between 1 and 999";
  if (deadline !== null && !validDate(deadline)) errors.application_deadline = "Enter a valid date";
  if (departmentId !== null && (!Number.isInteger(departmentId) || departmentId <= 0)) errors.department_id = "Select a valid department";

  const opt = (key, max, label) => {
    const v = cleanOrNull(body[key]);
    if (v !== null && v.length > max) errors[key] = `${label} can be at most ${max} characters`;
    return v;
  };
  const qualifications = opt("qualifications", 5000, "Qualifications");
  const experience = opt("experience", 100, "Experience");
  const skills = opt("skills", 2000, "Skills");
  const salaryRange = opt("salary_range", 100, "Salary range");

  return {
    errors,
    values: {
      title,
      department_id: departmentId,
      job_type: jobType,
      location,
      vacancies,
      description,
      qualifications,
      experience,
      skills,
      salary_range: salaryRange,
      application_deadline: deadline,
    },
  };
};

// ------------------------------------------------------------------ application payload
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const NAME_RE = /^[\p{L}][\p{L}\p{M} .'-]*$/u;
const KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Indian mobile: 10 digits starting 6-9, with an optional +91 / 91 / 0 in front.
const normalizePhone = (raw) => {
  const digits = clean(raw).replace(/[\s()-]/g, "");
  const m = digits.match(/^(?:\+?91|0)?([6-9]\d{9})$/);
  return m ? m[1] : null;
};

const validateApplication = (body = {}) => {
  const errors = {};
  const fullName = clean(body.full_name).replace(/\s+/g, " ");
  const email = clean(body.email).toLowerCase();
  const phone = normalizePhone(body.phone);
  const key = clean(body.submission_key).toLowerCase();
  const rawJob = clean(body.job_id);
  const jobId = rawJob === "" || rawJob === "general" ? null : Number(rawJob);

  if (fullName.length < 2) errors.full_name = "Please enter your full name";
  else if (fullName.length > 120) errors.full_name = "Name can be at most 120 characters";
  else if (!NAME_RE.test(fullName)) errors.full_name = "Name can contain letters, spaces, dot, apostrophe and hyphen only";
  if (!phone) errors.phone = "Enter a valid 10-digit mobile number";
  if (!email) errors.email = "Please enter your email";
  else if (email.length > 150 || !EMAIL_RE.test(email)) errors.email = "Enter a valid email address";
  if (!KEY_RE.test(key)) errors.submission_key = "Please reload the page and try again";
  if (jobId !== null && (!Number.isInteger(jobId) || jobId <= 0)) errors.job_id = "Invalid job";

  return { errors, values: { full_name: fullName, email, phone, submission_key: key, job_opening_id: jobId } };
};

// ------------------------------------------------------------------ resume file
const RESUME_TYPES = {
  pdf: { mime: "application/pdf", label: "PDF" },
  doc: { mime: "application/msword", label: "DOC" },
  docx: { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", label: "DOCX" },
};
// browsers report these for the three types; octet-stream is accepted only because some
// browsers send it for .doc / .docx - the file content decides
const ACCEPTED_MIME = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/octet-stream",
  "application/x-pdf",
  "",
]);

// file signature check: the extension and MIME type alone can be faked
const contentMatches = (buf, ext) => {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return false;
  if (ext === "pdf") return buf.subarray(0, 5).toString("latin1") === "%PDF-";
  if (ext === "doc") return buf.subarray(0, 8).toString("hex") === "d0cf11e0a1b11ae1"; // OLE2 (Word 97-2003)
  if (ext === "docx") {
    // a ZIP package that holds the Word main part
    if (buf.subarray(0, 4).toString("hex") !== "504b0304") return false;
    return buf.includes("word/", 0, "latin1");
  }
  return false;
};

const safeFileName = (name, ext) => {
  const base = clean(name)
    .replace(/[\\/]/g, "_")
    .replace(/[\u0000-\u001f\u007f"<>|:*?]/g, "")
    .slice(0, 200);
  return base || `resume.${ext}`;
};

// returns { ext, mime, name, size } or throws CareerError
const checkResume = (file) => {
  if (!file || !file.buffer) throw new CareerError(400, "Please attach your resume", "RESUME_REQUIRED", { errors: { resume: "Please attach your resume" } });
  const name = String(file.originalname || "");
  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  const max = resumeMaxBytes();
  const bad = (msg, code) => new CareerError(400, msg, code, { errors: { resume: msg } });
  if (!RESUME_TYPES[ext]) throw bad("Only PDF, DOC or DOCX files are allowed", "RESUME_TYPE");
  if (!ACCEPTED_MIME.has(String(file.mimetype || "").toLowerCase())) throw bad("Only PDF, DOC or DOCX files are allowed", "RESUME_TYPE");
  const size = file.buffer.length;
  if (size === 0) throw bad("The resume file is empty", "RESUME_EMPTY");
  if (size > max) throw bad(`The resume must be ${Math.round(max / 1024 / 1024)} MB or smaller`, "RESUME_TOO_LARGE");
  if (!contentMatches(file.buffer, ext)) throw bad("The file content does not match a PDF, DOC or DOCX file", "RESUME_TYPE");
  return { ext, mime: RESUME_TYPES[ext].mime, name: safeFileName(name, ext), size };
};

// ------------------------------------------------------------------ public apply limit (per IP, in memory)
const hits = new Map(); // ip -> [timestamps]
const HOUR = 60 * 60 * 1000;

const clientIp = (req) => {
  const fwd = req.headers && req.headers["x-forwarded-for"];
  const first = fwd ? String(fwd).split(",")[0].trim() : "";
  return (first || req.ip || (req.socket && req.socket.remoteAddress) || "").slice(0, 45);
};

const takeApplySlot = (ip, now = Date.now()) => {
  const key = ip || "unknown";
  const list = (hits.get(key) || []).filter((t) => now - t < HOUR);
  if (list.length >= applyPerHour()) {
    hits.set(key, list);
    return false;
  }
  list.push(now);
  hits.set(key, list);
  // keep the map small
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (!v.some((t) => now - t < HOUR)) hits.delete(k);
  }
  return true;
};
const resetApplySlots = () => hits.clear();

// ------------------------------------------------------------------ http helpers (same shape as the other modules)
const ok = (res, data, message = "OK", status = 200) => res.status(status).json({ success: true, message, data });

const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e instanceof CareerError) {
      return res.status(e.status).json({ success: false, message: e.message, code: e.code || undefined, ...(e.extra || {}) });
    }
    console.error("careers error:", e);
    if (res.headersSent) return undefined;
    return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
  }
};

const fieldErrors = (errors) => {
  const keys = Object.keys(errors || {});
  if (!keys.length) return;
  throw new CareerError(400, errors[keys[0]], "VALIDATION", { errors });
};

module.exports = {
  ok,
  wrap,
  fieldErrors,
  CareerError,
  PERM,
  JOB_STATUS,
  JOB_STATUS_LABEL,
  JOB_TYPES,
  APP_STATUS,
  APP_STATUS_LABEL,
  GENERAL_LABEL,
  DUPLICATE_DAYS,
  NOTIFY_TYPE,
  resumeMaxBytes,
  clean,
  cleanOrNull,
  validDate,
  idOf,
  ymd,
  validateJob,
  validateApplication,
  normalizePhone,
  checkResume,
  contentMatches,
  safeFileName,
  clientIp,
  takeApplySlot,
  resetApplySlots,
};

// NEW (crm11) — Penalty Requests: rules shared by the model and the controller.
//
// A penalty request is an ALLEGATION, not a finding:
//   Report (raised)  ->  Employee response  ->  Independent review (approve / reject)
// The proposed action / amount are kept apart from the reviewer's final action / amount.
// Nothing here creates a salary deduction: an approved request is a recorded decision only.
//
// Stored in the existing emp_penalty table (one row per request, extra columns from
// sql/07_crm11_penalty_requests.sql); old rows written by the React "Employee Penalty"
// page have no request_no and are not part of this workflow.

// existing permission (React "Employee Penalty") reused for raising requests
const RAISE_PERMISSION = "penalty_send";
// new permission: independent reviewer
const REVIEW_PERMISSION = "PENALTY_REVIEW";

const STATUS = Object.freeze({
  PENDING_RESPONSE: "PENDING_RESPONSE",
  PENDING_REVIEW: "PENDING_REVIEW",
  APPROVED: "APPROVED",
  REJECTED: "REJECTED",
  WITHDRAWN: "WITHDRAWN",
});
const OPEN_STATUSES = [STATUS.PENDING_RESPONSE, STATUS.PENDING_REVIEW];

const STATUS_LABEL = Object.freeze({
  PENDING_RESPONSE: "Pending employee response",
  PENDING_REVIEW: "Pending review",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  WITHDRAWN: "Withdrawn",
});

// proposed / final actions (key -> label); the amount applies to MONETARY_PENALTY only
const ACTIONS = Object.freeze({
  WRITTEN_WARNING: "Written warning",
  FINAL_WARNING: "Final written warning",
  MONETARY_PENALTY: "Monetary penalty",
  OTHER: "Other disciplinary action",
});
const AMOUNT_ACTION = "MONETARY_PENALTY";

// evidence: up to 3 files, 750 KB each
const EVIDENCE_MAX_FILES = 3;
const EVIDENCE_MAX_BYTES = 750 * 1024;
const EVIDENCE_MIME = Object.freeze({
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
});
const EVIDENCE_EXT = ["jpg", "jpeg", "png", "webp", "pdf"];
const UPLOAD_TYPE = "penalty_evidence"; // utils/fileUpload.js folderMap key

// days the employee has to respond before the reviewer may decide without a response
const RESPONSE_DAYS = (() => {
  const n = Number(process.env.PENALTY_RESPONSE_DAYS);
  return Number.isInteger(n) && n >= 0 && n <= 30 ? n : 3;
})();

class PenaltyError extends Error {
  constructor(status, message, code = null, extra = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const requestNo = (id) => `PEN-${String(id).padStart(5, "0")}`;

const fmtDate = (ymd) => {
  const [y, m, d] = String(ymd || "").slice(0, 10).split("-");
  return y && m && d ? `${d}-${m}-${y}` : String(ymd || "");
};

const money = (v) => Math.round((Number(v) || 0) * 100) / 100;

// India mobile for WhatsApp click-to-chat: 10 digits -> 91XXXXXXXXXX
const whatsappNumber = (raw) => {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.length === 10 && /^[6-9]/.test(digits)) return `91${digits}`;
  if (digits.length === 12 && digits.startsWith("91") && /^[6-9]/.test(digits.slice(2))) return digits;
  if (digits.length === 11 && digits.startsWith("0") && /^[6-9]/.test(digits.slice(1))) return `91${digits.slice(1)}`;
  return null;
};

module.exports = {
  RAISE_PERMISSION,
  REVIEW_PERMISSION,
  STATUS,
  OPEN_STATUSES,
  STATUS_LABEL,
  ACTIONS,
  AMOUNT_ACTION,
  EVIDENCE_MAX_FILES,
  EVIDENCE_MAX_BYTES,
  EVIDENCE_MIME,
  EVIDENCE_EXT,
  UPLOAD_TYPE,
  RESPONSE_DAYS,
  PenaltyError,
  requestNo,
  fmtDate,
  money,
  whatsappNumber,
};

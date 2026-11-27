// Additional Discount (ADR): shared constants.
// Database: sql_adr_v3/01_adr_additional_discount.sql

const CODES = {
  VIEW: "VIEW_ADDITIONAL_DISCOUNT",
  CREATE: "CREATE_ADDITIONAL_DISCOUNT",
  EDIT: "EDIT_ADDITIONAL_DISCOUNT",
  CANCEL: "CANCEL_ADDITIONAL_DISCOUNT",
  RSM_QUEUE: "RSM_APPROVE_ADDITIONAL_DISCOUNT", // monitoring only; the chain RSM needs no code
  FINAL: "FINAL_APPROVE_ADDITIONAL_DISCOUNT",
  VIEW_ALL: "VIEW_ALL_ADDITIONAL_DISCOUNT",
  VIEW_TEAM: "VIEW_TEAM_ADDITIONAL_DISCOUNT",
  REPORTS: "VIEW_ADDITIONAL_DISCOUNT_REPORTS",
  SETTINGS: "MANAGE_ADDITIONAL_DISCOUNT_SETTINGS",
};

const STATUS = {
  DRAFT: "DRAFT",
  PENDING_RSM: "PENDING_RSM",
  PENDING_FINAL: "PENDING_FINAL",
  CLARIFICATION: "CLARIFICATION",
  APPROVED: "APPROVED",
  PARTIALLY_APPROVED: "PARTIALLY_APPROVED",
  REJECTED: "REJECTED",
  CANCELLED: "CANCELLED",
  EXPIRED: "EXPIRED",
};

const STATUS_LABEL = {
  DRAFT: "Draft",
  PENDING_RSM: "Pending RSM",
  PENDING_FINAL: "Pending Final Approval",
  CLARIFICATION: "Clarification Required",
  APPROVED: "Approved",
  PARTIALLY_APPROVED: "Partially Approved",
  REJECTED: "Rejected",
  CANCELLED: "Cancelled",
  EXPIRED: "Expired",
};

// a request "in approval": blocks a second request for the same party + product
const IN_APPROVAL = [STATUS.PENDING_RSM, STATUS.PENDING_FINAL, STATUS.CLARIFICATION];
// approved: its lines may be used on Sales (inside the validity period)
const ACTIVE = [STATUS.APPROVED, STATUS.PARTIALLY_APPROVED];
// requester may still change it
const EDITABLE = [STATUS.DRAFT, STATUS.CLARIFICATION];
// cancel allowed (approved ones only for CANCEL_ADDITIONAL_DISCOUNT holders)
const CANCELLABLE_OPEN = [STATUS.DRAFT, ...IN_APPROVAL];

const ITEM = { PENDING: "PENDING", APPROVED: "APPROVED", MODIFIED: "MODIFIED", REJECTED: "REJECTED" };
const USABLE_ITEM = [ITEM.APPROVED, ITEM.MODIFIED];

const UTIL = { RESERVED: "RESERVED", CONSUMED: "CONSUMED", RELEASED: "RELEASED" };

// beat_notifications.type (varchar(40)); ref_id = adr_requests.id, plan_id = NULL
const NOTIFY = {
  SUBMITTED: "ADR_SUBMITTED", // to the RSM
  FINAL_PENDING: "ADR_FINAL_PENDING", // to every final approver
  RSM_APPROVED: "ADR_RSM_APPROVED",
  RSM_REJECTED: "ADR_RSM_REJECTED",
  RSM_SKIPPED: "ADR_RSM_SKIPPED",
  APPROVED: "ADR_APPROVED",
  PARTIALLY_APPROVED: "ADR_PARTIALLY_APPROVED",
  REJECTED: "ADR_REJECTED",
  CLARIFICATION: "ADR_CLARIFICATION",
  CLARIFICATION_REPLIED: "ADR_CLARIFICATION_REPLIED",
  CANCELLED: "ADR_CANCELLED",
  EXPIRING: "ADR_EXPIRING",
  EXPIRED: "ADR_EXPIRED",
};
// "please act" notifications, marked read once the stage is decided
const ACTION_NOTIFY = [NOTIFY.SUBMITTED, NOTIFY.FINAL_PENDING, NOTIFY.CLARIFICATION_REPLIED];

const DEFAULT_SETTINGS = {
  validity_days: "30",
  expiry_warning_days: "3",
  rsm_job_roles: "RSM,Regional Sales Manager",
  max_discount_pct: "",
  require_attachment: "0",
  max_attachments: "5",
  max_attachment_mb: "10",
  request_prefix: "ADR",
};

const ADMIN_ROLES = ["ADMIN", "SUPER_ADMIN"];
const MAX_CHAIN_DEPTH = 25;
const MAX_ITEMS = 50;
const UPLOAD_TYPE = "adr_documents"; // utils/fileUpload.js folderMap key
const ALLOWED_MIME = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
];

// information-only fields from the HTML design (never change routing or amounts)
const ORDER_LINK_TYPES = ["PRE_ORDER", "SALES_ORDER", "EXISTING_ORDER", "OTHER"];
const PAYMENT_TERMS = ["ADVANCE", "CASH", "AGAINST_DISPATCH", "CREDIT", "PART_ADVANCE", "OTHER"];

module.exports = {
  CODES,
  STATUS,
  STATUS_LABEL,
  IN_APPROVAL,
  ACTIVE,
  EDITABLE,
  CANCELLABLE_OPEN,
  ITEM,
  USABLE_ITEM,
  UTIL,
  NOTIFY,
  ACTION_NOTIFY,
  DEFAULT_SETTINGS,
  ADMIN_ROLES,
  MAX_CHAIN_DEPTH,
  MAX_ITEMS,
  UPLOAD_TYPE,
  ALLOWED_MIME,
  ORDER_LINK_TYPES,
  PAYMENT_TERMS,
};

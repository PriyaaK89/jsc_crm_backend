// services/drafts/draftTypes.js — NEW (transaction drafts, Dec 2026)
// The eight direct transactions that can be saved as a draft, the table each one posts to,
// and the attachment fields its create API accepts (the same multer field names).

const DRAFT_TYPES = {
  SALE:        { table: "sales",          attachmentFields: ["bill_t_image", "dispatch_doc_image"] },
  PURCHASE:    { table: "purchases",      attachmentFields: ["bill_t_image", "dispatch_doc_image"] },
  CREDIT_NOTE: { table: "credit_notes",   attachmentFields: ["bill_t_image", "dispatch_doc_image"] },
  DEBIT_NOTE:  { table: "debit_notes",    attachmentFields: ["bill_t_image", "dispatch_doc_image"] },
  RECEIPT:     { table: "receipts",       attachmentFields: ["attachment"] },
  PAYMENT:     { table: "payments",       attachmentFields: ["attachment"] },
  CONTRA:      { table: "contra_master",  attachmentFields: [] },
  JOURNAL:     { table: "journal_master", attachmentFields: [] },
};

const STATUSES = ["DRAFT", "POSTED", "DISCARDED"];

// every voucher column that can hold a file path (used before removing a draft file,
// so a file a voucher points to is never removed)
const VOUCHER_FILE_COLUMNS = [
  ["sales", "bill_t_image"], ["sales", "dispatch_doc_image"],
  ["purchases", "bill_t_image"], ["purchases", "dispatch_doc_image"],
  ["credit_notes", "bill_t_image"], ["credit_notes", "dispatch_doc_image"],
  ["debit_notes", "bill_t_image"], ["debit_notes", "dispatch_doc_image"],
  ["receipts", "attachment"], ["payments", "attachment"],
];

const isDraftType = (t) => Object.prototype.hasOwnProperty.call(DRAFT_TYPES, t);

module.exports = { DRAFT_TYPES, STATUSES, VOUCHER_FILE_COLUMNS, isDraftType };

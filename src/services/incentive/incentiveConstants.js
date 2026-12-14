// services/incentive/incentiveConstants.js — NEW (Incentive Management, Release 1, Dec 2026)
// Every fixed list the module uses, in one place. Status values below were verified against
// the database (Q1-Q15, F1-F13, 11 Dec 2026) — they are the enum values of your tables.

const FORMULA_VERSION = "INC-F1"; // stored on every scheme version and calculation

const MEASURES = Object.freeze(["SALES", "COLLECTION", "VISITS", "ABS", "NEW_DISTRIBUTOR"]);
const METHODS = Object.freeze(["SLAB", "PERCENT_OF_ACHIEVEMENT", "FIXED", "PER_UNIT"]);
const PERIOD_TYPES = Object.freeze(["MONTHLY", "QUARTERLY", "FINANCIAL_YEAR", "CROP_SEASON", "CUSTOM"]);
const ACHIEVEMENT_SCOPES = Object.freeze(["SELF", "TEAM_ALL", "TEAM_DIRECT"]);
const TARGET_SOURCES = Object.freeze(["EMPLOYEE_TARGET", "VISIT_TARGET", "SCHEME_TARGET", "NONE"]);
const SCHEME_STATUSES = Object.freeze(["DRAFT", "ACTIVE", "PAUSED", "CLOSED", "ARCHIVED"]);
const CALC_STATUSES = Object.freeze(["CALCULATED", "IN_APPROVAL", "ON_HOLD", "REJECTED", "APPROVED", "PAID", "VOID"]);

// calculation rows a new run may overwrite; every other status is locked
const RECALCULABLE = Object.freeze(["CALCULATED", "REJECTED"]);

// which target sources each measure may use (decision B5: reuse existing targets; scheme
// targets only where no target system exists — ABS, and sales of chosen categories / items)
const MEASURE_TARGET_SOURCES = Object.freeze({
  SALES: ["EMPLOYEE_TARGET", "SCHEME_TARGET", "NONE"], // SCHEME_TARGET only with a category / item filter
  COLLECTION: ["EMPLOYEE_TARGET", "NONE"],
  NEW_DISTRIBUTOR: ["EMPLOYEE_TARGET", "NONE"],
  VISITS: ["VISIT_TARGET", "NONE"],
  ABS: ["SCHEME_TARGET", "NONE"],
});

// employee_targets.target_type for each measure (verified enum: SALE, COLLECTION, NEW_DISTRIBUTOR)
const EMPLOYEE_TARGET_TYPE = Object.freeze({ SALES: "SALE", COLLECTION: "COLLECTION", NEW_DISTRIBUTOR: "NEW_DISTRIBUTOR" });

// ---- verified source values ------------------------------------------------------------
const SALE_COUNTED_STATUS = "ACTIVE"; // sales.status / credit_notes.status enum('ACTIVE','CANCELLED') — decision B1a
const VISIT_STATUSES = Object.freeze(["PENDING", "VERIFIED", "NOT_VERIFIED"]); // visits.verification_status (no REJECTED value exists)
const VISIT_DEFAULT_STATUSES = Object.freeze(["VERIFIED"]); // decision B3
const VISIT_TYPES = Object.freeze(["distributor", "retailer", "farmer"]);
const VISIT_PURPOSES = Object.freeze([
  "new_dist_planning", "sales_order", "sales_return", "collection", "others", "product_discussion",
  "stock_check", "scheme_discussion", "complaint", "demand_generation", "farmer_meeting",
  "recovery_followup", "product_demonstration", "competitor_information",
]);
const ABS_STATUSES = Object.freeze([
  "DRAFT", "SUBMITTED", "RETURNED", "REJECTED", "APPROVED", "CONFIRMED",
  "PARTIALLY_DISPATCHED", "DISPATCHED", "DELIVERED", "CLOSED", "CANCELLED",
]);
const ABS_DEFAULT_STATUSES = Object.freeze(["CONFIRMED", "PARTIALLY_DISPATCHED", "DISPATCHED", "DELIVERED"]); // decision B4
const ABS_BASES = Object.freeze(["BOOKED_QTY", "BOOKING_AMOUNT", "ADVANCE_RECEIVED", "BOOKING_COUNT"]);
const ABS_PAYMENT_COUNTED_STATUS = "POSTED"; // abs_payments.status enum('PENDING_VERIFICATION','POSTED','BOUNCED','REJECTED')
const ABS_PAYMENT_BOUNCED_STATUS = "BOUNCED";
const SALES_BASES = Object.freeze(["AMOUNT", "QUANTITY"]);
const DEBTORS_GROUP = "Sundry Debtors"; // same group the NEW_DISTRIBUTOR target uses

// ---- approval ----------------------------------------------------------------------------
const MAX_LEVELS = 5;
// permission code of each approval slot (level 1 = reporting manager, no code)
const LEVEL_CODES = Object.freeze({
  2: "VERIFY_INCENTIVES_ACCOUNTS",
  3: "VERIFY_INCENTIVES_HR",
  4: "APPROVE_INCENTIVES_MANAGEMENT",
  5: "APPROVE_INCENTIVES_FINAL",
});

const IST_OFFSET_MINUTES = 330; // period boundaries are IST calendar dates (decision B7)

module.exports = {
  FORMULA_VERSION, MEASURES, METHODS, PERIOD_TYPES, ACHIEVEMENT_SCOPES, TARGET_SOURCES,
  SCHEME_STATUSES, CALC_STATUSES, RECALCULABLE, MEASURE_TARGET_SOURCES, EMPLOYEE_TARGET_TYPE,
  SALE_COUNTED_STATUS, VISIT_STATUSES, VISIT_DEFAULT_STATUSES, VISIT_TYPES, VISIT_PURPOSES,
  ABS_STATUSES, ABS_DEFAULT_STATUSES, ABS_BASES, ABS_PAYMENT_COUNTED_STATUS, ABS_PAYMENT_BOUNCED_STATUS,
  SALES_BASES, DEBTORS_GROUP, MAX_LEVELS, LEVEL_CODES, IST_OFFSET_MINUTES,
};

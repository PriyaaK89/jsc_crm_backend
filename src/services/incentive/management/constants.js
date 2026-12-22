// services/incentive/management/constants.js — NEW (Incentive Management, prototype match, Dec 2026)
// Every fixed list of the Incentive Management module, taken from the prototype (views-incentive.js / api.js) and
// your confirmed decisions (plan decisions 1-46). Stored values are codes; the API shows the
// prototype's labels. Nothing here invents an amount, rate or rule.

// ---- Create Scheme option lists (prototype) --------------------------------------------
const CATEGORIES = Object.freeze(["Sales", "Collection", "Distribution", "ABS", "Team", "Crop Season", "Special Campaign", "Retention", "Gift & Tour", "Other"]);
const SCHEME_TYPES = Object.freeze(["Monetary", "Non-Monetary", "Monetary + Gift"]);
const REWARD_TYPES = Object.freeze(["Cash", "Gift", "Tour", "Points", "Monetary + Gift"]);

// Frequency: label <-> code. Daily / Weekly are shown but disabled (decisions 10, 36).
const FREQUENCIES = Object.freeze([
  { label: "Daily", code: "DAILY", enabled: false, reason: "Disabled until a day cut-off rule is defined" },
  { label: "Weekly", code: "WEEKLY", enabled: false, reason: "Disabled until a week-start rule is defined" },
  { label: "Monthly", code: "MONTHLY", enabled: true },
  { label: "Quarterly", code: "QUARTERLY", enabled: true, note: "3-month periods counted from the scheme start date; the last one ends with the scheme (a scheme starting 1 Apr / 1 Jul / 1 Oct / 1 Jan follows the financial-year quarters)" },
  { label: "Seasonal", code: "SEASONAL", enabled: true, note: "Uses the scheme's own start and end dates" },
  { label: "Yearly", code: "YEARLY", enabled: true, note: "12-month periods counted from the scheme start date (a scheme starting 1 Apr follows the financial year April-March)" },
  { label: "One-Time", code: "ONE_TIME", enabled: true, note: "Custom date range: the scheme's start and end dates" },
]);

const COMBINATION_RULES = Object.freeze([
  { label: "Allow Multiple", code: "ALLOW_MULTIPLE" },
  { label: "Restrict Duplicate", code: "RESTRICT_DUPLICATE" },
  { label: "Highest Only", code: "HIGHEST_ONLY" },
  { label: "Priority-Based", code: "PRIORITY_BASED" },
]);

// ---- calculation methods (prototype METHODS) -------------------------------------------
const METHODS = Object.freeze([
  { id: "achievement-slab", label: "Achievement % Slab", slab: true, target: true },
  { id: "progressive-slab", label: "Progressive Slab (band-wise % of base)", slab: true, target: true },
  { id: "target-percentage", label: "Achievement % (slab lookup)", slab: true, target: true },
  { id: "percentage", label: "Percentage of Value", target: true },
  { id: "fixed", label: "Fixed Amount (on qualifying achievement)", target: true },
  { id: "points", label: "Points-Based", target: true },
  { id: "per-unit", label: "Per Unit (visit / distributor / order / ABS / packet)" },
  { id: "milestone", label: "Milestone (gift / cash ladder)", milestone: true },
  { id: "weighted", label: "Weighted Multi-Target", slab: true },
  { id: "team", label: "Team Target (direct + indirect reports)", slab: true },
]);
const METHOD_IDS = Object.freeze(METHODS.map((m) => m.id));
const methodById = (id) => METHODS.find((m) => m.id === id) || null;

// Per Unit units (prototype labels)
const PER_UNIT_UNITS = Object.freeze([
  { id: "visits", label: "Verified visit" },
  { id: "distributors", label: "Stage-qualified distributor" },
  { id: "orders", label: "Qualifying sales order" },
  { id: "abs", label: "Confirmed ABS booking" },
  { id: "packets", label: "ABS packet / bag" },
]);

// Distributor onboarding stages (prototype list + "Distributor Approved"): only Created and
// Approved have a data source (decision 16). Created = distributors.created_at, Approved =
// distributors.approving_date; credited to distributors.created_by (the only employee column).
const DISTRIBUTOR_STAGES = Object.freeze([
  { label: "Distributor Created", code: "CREATED", supported: true },
  { label: "Distributor Approved", code: "APPROVED", supported: true },
  { label: "KYC Completed", code: "KYC", supported: false },
  { label: "Agreement Completed", code: "AGREEMENT", supported: false },
  { label: "Security Deposit Received", code: "DEPOSIT", supported: false },
  { label: "First Order Completed", code: "FIRST_ORDER", supported: false },
  { label: "Distributor Activated", code: "ACTIVATED", supported: false },
]);
const NO_SOURCE = "No data source available";

// Exclusion checkboxes (prototype). gst + unapproved are always on and locked (decision 9).
const EXCLUSIONS = Object.freeze([
  { id: "gst", label: "Exclude GST", locked: true },
  { id: "returns", label: "Exclude returns", locked: false },
  { id: "creditnotes", label: "Exclude credit notes", locked: false },
  { id: "unapproved", label: "Exclude draft/cancelled/unapproved", locked: true },
]);

// ---- target types (prototype list of 19) -----------------------------------------------
// source: EMPLOYEE (employee_targets), VISIT_TEMPLATE (visit target templates, decision 23),
//         BEAT (planned parties of approved beat plans, decision 22), SCHEME (scheme target
//         entered with the Targets button, decision 31), TEAM (Team method only), NONE.
// unit: what the achieved value counts. valueBased = an amount in Rs (Percentage of Value).
const TARGET_TYPES = Object.freeze([
  { code: "SALES", label: "Sales Target", source: "EMPLOYEE", employeeType: "SALE", unit: "INR", valueBased: true, salesBased: true },
  { code: "COLLECTION", label: "Collection Target", source: "EMPLOYEE", employeeType: "COLLECTION", unit: "INR", valueBased: true },
  { code: "NEW_DISTRIBUTOR", label: "New Distributor Opening Target", source: "EMPLOYEE", employeeType: "NEW_DISTRIBUTOR", unit: "DISTRIBUTORS" },
  { code: "DISTRIBUTOR_ACTIVATION", label: "Distributor Activation Target", source: "NONE", unit: "DISTRIBUTORS", reason: NO_SOURCE },
  { code: "DISTRIBUTOR_VISIT", label: "Distributor Visit Target", source: "VISIT_TEMPLATE", visitType: "distributor", unit: "VISITS" },
  { code: "RETAILER_VISIT", label: "Retailer Visit Target", source: "VISIT_TEMPLATE", visitType: "retailer", unit: "VISITS" },
  { code: "FARMER_VISIT", label: "Farmer Visit Target", source: "VISIT_TEMPLATE", visitType: "farmer", unit: "VISITS" },
  { code: "PRODUCTIVE_VISIT", label: "Productive Visit Target", source: "SCHEME", unit: "VISITS" },
  { code: "BEAT_PLAN", label: "Beat Plan Achievement Target", source: "BEAT", unit: "PARTIES" },
  { code: "ORDER_BOOKING", label: "Order Booking Target", source: "SCHEME", unit: "ORDERS" },
  { code: "ABS_BOOKING", label: "ABS Booking Target", source: "SCHEME", unit: "BOOKINGS" },
  { code: "CROP_WISE", label: "Crop-Wise Target", source: "SCHEME", unit: "INR", valueBased: true, salesBased: true, needs: "crops" },
  { code: "ITEM_WISE", label: "Item-Wise Target", source: "SCHEME", unit: "INR", valueBased: true, salesBased: true, needs: "products" },
  { code: "QUANTITY_WISE", label: "Quantity-Wise Target", source: "SCHEME", unit: "QTY", salesBased: true, needs: "products" },
  { code: "FARMER_MEETING", label: "Farmer Meeting Target", source: "SCHEME", unit: "VISITS" },
  { code: "FIELD_DEMO", label: "Field Demonstration Target", source: "SCHEME", unit: "DEMOS" },
  { code: "RETAILER_DEVELOPMENT", label: "Retailer Development Target", source: "NONE", unit: "RETAILERS", reason: NO_SOURCE },
  { code: "OVERDUE_RECOVERY", label: "Overdue Payment Recovery Target", source: "SCHEME", unit: "INR", valueBased: true },
  { code: "TEAM", label: "Team Target", source: "TEAM", unit: "MIXED", reason: "Use the Team Target method" },
]);
const ttByCode = (code) => TARGET_TYPES.find((t) => t.code === code) || null;
const ttByLabel = (label) => TARGET_TYPES.find((t) => t.label === label) || null;
// accepts a label (prototype) or a code
const ttResolve = (v) => (v === null || v === undefined ? null : ttByLabel(String(v)) || ttByCode(String(v)));
const ttSelectable = (t) => !!t && t.source !== "NONE" && t.source !== "TEAM";

const UNIT_LABELS = Object.freeze({ INR: "₹", VISITS: "visits", PARTIES: "parties", ORDERS: "orders", BOOKINGS: "bookings", QTY: "qty", DEMOS: "demos", DISTRIBUTORS: "distributors", RETAILERS: "retailers", PACKETS: "packets", MIXED: "" });

// ---- verified source values (decisions 19-22, B3, B4) ----------------------------------
const PRODUCTIVE_OUTCOMES = Object.freeze(["successful", "order_received", "payment_received"]); // decision 19
const FARMER_MEETING_PURPOSE = "farmer_meeting";
const DEMO_COUNTED_STATUS = "COMPLETED"; // decision 20
const ORDER_TRANSACTION_TYPE = "SALES";
const ORDER_COUNTED_STATUS = "APPROVED";
const OVERDUE_REFERENCE_TYPE = "AGST REF"; // confirmed rule
const OVERDUE_DR_CR = "Cr";

// ---- statuses (prototype labels) -------------------------------------------------------
const SCHEME_STATUS_LABEL = Object.freeze({ DRAFT: "Draft", PUBLISHED: "Published", ACTIVE: "Active", PAUSED: "Paused", CLOSED: "Closed", ARCHIVED: "Archived" });
const SCHEME_STATUS_CODE = Object.freeze(Object.fromEntries(Object.entries(SCHEME_STATUS_LABEL).map(([k, v]) => [v, k])));

// Approval level numbers are fixed slots (Batch 1): 1 RM, 2 Accounts, 3 HR = verification;
// 4 Management, 5 Final = approval (decision 1, point 2 mapping).
const VERIFY_LEVELS = Object.freeze([1, 2, 3]);
const CALC_STATUS_LABELS = Object.freeze(["Provisional", "Pending Verification", "Verified", "Pending Approval", "Approved", "PayoutScheduled", "Paid", "On Hold", "Rejected", "Disputed", "Void"]);
const LOCKED_CODES = Object.freeze(["APPROVED", "PAYOUT_SCHEDULED", "PAID"]);
const RECALCULABLE = Object.freeze(["CALCULATED", "REJECTED"]);

// calc (with chain + current_step) -> prototype label
const calcStatusLabel = (c) => {
  switch (c.status) {
    case "CALCULATED": return "Provisional";
    case "IN_APPROVAL": {
      const step = Array.isArray(c.chain) ? c.chain[c.current_step] : null;
      const lvl = step ? Number(step.level_no) : null;
      if (lvl === 4) return "Verified";
      if (lvl === 5) return "Pending Approval";
      return "Pending Verification";
    }
    case "APPROVED": return "Approved";
    case "PAYOUT_SCHEDULED": return "PayoutScheduled";
    case "PAID": return "Paid";
    case "ON_HOLD": return "On Hold";
    case "REJECTED": return "Rejected";
    case "DISPUTED": return "Disputed";
    case "VOID": return "Void";
    default: return c.status;
  }
};
// label -> stored code (the three approval labels all live in IN_APPROVAL)
const CALC_LABEL_TO_CODE = Object.freeze({
  Provisional: "CALCULATED", "Pending Verification": "IN_APPROVAL", Verified: "IN_APPROVAL", "Pending Approval": "IN_APPROVAL",
  Approved: "APPROVED", PayoutScheduled: "PAYOUT_SCHEDULED", Paid: "PAID", "On Hold": "ON_HOLD", Rejected: "REJECTED", Disputed: "DISPUTED", Void: "VOID",
});

const PAYOUT_STATUS_LABEL = Object.freeze({ SCHEDULED: "Scheduled", ON_HOLD: "On Hold", PAID: "Paid", CANCELLED: "Cancelled" });
const PAYMENT_MODES = Object.freeze(["Bank Transfer", "Cash", "Cheque", "UPI", "Gift", "Tour", "Points"]);
const REWARD_STATUS_LABEL = Object.freeze({ UNLOCKED: "Unlocked", DELIVERED: "Delivered", CANCELLED: "Cancelled" });
const ADJ_STATUS_LABEL = Object.freeze({ SUGGESTED: "Suggested", APPLIED: "Applied", DISMISSED: "Dismissed" });
const DISPUTE_STATUS_LABEL = Object.freeze({ OPEN: "Open", UPHELD: "Upheld", REJECTED: "Rejected" });
const DISPUTE_REASONS = Object.freeze(["Wrong achievement figure", "Target not credited", "Slab applied incorrectly", "Duplicate deduction", "Missing visit / order credit", "Other"]);
const BUDGET_SCOPES = Object.freeze({ monthly: "MONTHLY", seasonal: "SEASONAL", scheme: "SCHEME" });

// notification types (beat_notifications.type, varchar(40)); prefix INC_ = Incentives bell category
const NOTIFY = Object.freeze({
  SCHEME_ASSIGNED: "INC_SCHEME_ASSIGNED",
  APPROVED: "INC_APPROVED",
  PAID: "INC_PAID",
  DISPUTE_RAISED: "INC_DISPUTE_RAISED",
});

const FORMULA_VERSION = "INC-F2";

module.exports = {
  CATEGORIES, SCHEME_TYPES, REWARD_TYPES, FREQUENCIES, COMBINATION_RULES, METHODS, METHOD_IDS, methodById,
  PER_UNIT_UNITS, DISTRIBUTOR_STAGES, NO_SOURCE, EXCLUSIONS, TARGET_TYPES, ttByCode, ttByLabel, ttResolve, ttSelectable,
  UNIT_LABELS, PRODUCTIVE_OUTCOMES, FARMER_MEETING_PURPOSE, DEMO_COUNTED_STATUS, ORDER_TRANSACTION_TYPE,
  ORDER_COUNTED_STATUS, OVERDUE_REFERENCE_TYPE, OVERDUE_DR_CR, SCHEME_STATUS_LABEL, SCHEME_STATUS_CODE,
  VERIFY_LEVELS, CALC_STATUS_LABELS, LOCKED_CODES, RECALCULABLE, calcStatusLabel, CALC_LABEL_TO_CODE,
  PAYOUT_STATUS_LABEL, PAYMENT_MODES, REWARD_STATUS_LABEL, ADJ_STATUS_LABEL, DISPUTE_STATUS_LABEL, DISPUTE_REASONS,
  BUDGET_SCOPES, NOTIFY, FORMULA_VERSION,
};

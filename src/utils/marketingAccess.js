// Marketing department: automatic permissions for the Marketing APK workflows.
//
// The rule (one place, used by every permission check through Permission.getUserAccess):
//   users.department_id = MARKETING_DEPARTMENT_ID (read from the database on every request,
//   never from the app)  ->  the user also has MARKETING_AUTO_CODES, as if assigned.
//   Every other department  ->  only the permissions assigned in user_permissions.
//   Admin / Super Admin     ->  everything, as before.
//
// MARKETING_AUTO_CODES has NO approval, settings, delete, "view all" or user-management code.
// Those stay assigned per person, for Marketing employees too.
// Team data (attendance, visits, route, target history of other employees) is NOT given
// through codes: Marketing employees see their own reporting team only
// (permission.middleware.checkPermissionOrTeam).

const MARKETING_DEPARTMENT_ID = 2;

// New permissions: one per Marketing APK feature. permissions.module = "Marketing APK".
// Other departments need them assigned (sql/2026_11_27_marketing_apk_permissions.sql).
const APK = Object.freeze({
  VISITS: "APK_VISITS",
  BEAT_PLAN: "APK_BEAT_PLAN",
  SALES_ORDER: "APK_SALES_ORDER",
  RECEIPT: "APK_RECEIPT",
  CREDIT_NOTE: "APK_CREDIT_NOTE",
  DEALER_LIST: "APK_DEALER_LIST",
  PRICE_LIST: "APK_PRICE_LIST",
  TARGETS: "APK_TARGETS",
  PRODUCT_DEMO: "APK_PRODUCT_DEMO",
  ADVANCE_BOOKING: "APK_ADVANCE_BOOKING",
});

// code -> name shown in messages and in the permission screens (same as permissions.name)
const APK_FEATURE_NAMES = Object.freeze({
  [APK.VISITS]: "Visits (APK)",
  [APK.BEAT_PLAN]: "Beat Plan (APK)",
  [APK.SALES_ORDER]: "Sales Order (APK)",
  [APK.RECEIPT]: "Receipt (APK)",
  [APK.CREDIT_NOTE]: "Credit Note (APK)",
  [APK.DEALER_LIST]: "Dealer List (APK)",
  [APK.PRICE_LIST]: "Price List (APK)",
  [APK.TARGETS]: "My Targets (APK)",
  [APK.PRODUCT_DEMO]: "Product Demo (APK)",
  [APK.ADVANCE_BOOKING]: "Advance Booking (APK)",
});

// Existing permissions that the Marketing APK workflows need (field level only).
const MARKETING_EXISTING_CODES = Object.freeze([
  "VIEW_NOTIFICATION", // APK notifications list (/auth/get-notifications)
  "VIEW_HOLIDAY", // holiday calendar (/get-holidays-yearly)
  "CREATE_DISTRIBUTOR", // Distributor Onboarding (/create-distributor)
  "CREATE_BUSINESS_PLAN", // create / edit / submit own Business Plan
  "VIEW_ADDITIONAL_DISCOUNT", // Additional Discount: own requests
  "CREATE_ADDITIONAL_DISCOUNT",
  "EDIT_ADDITIONAL_DISCOUNT",
  "VIEW_TEAM_ADDITIONAL_DISCOUNT", // own reporting team's requests only
]);

const MARKETING_AUTO_CODES = Object.freeze([...Object.values(APK), ...MARKETING_EXISTING_CODES]);

const isMarketingDepartment = (departmentId) =>
  departmentId !== null && departmentId !== undefined && Number(departmentId) === MARKETING_DEPARTMENT_ID;

const featureName = (code) => APK_FEATURE_NAMES[code] || code;

module.exports = {
  MARKETING_DEPARTMENT_ID,
  APK,
  APK_FEATURE_NAMES,
  MARKETING_EXISTING_CODES,
  MARKETING_AUTO_CODES,
  isMarketingDepartment,
  featureName,
};

// GET /dealer-list?search=&page=1&limit=20
// GET /dealer-list/:ledger_id/visits?page=1&limit=20
//
// Who sees which dealers:
//   - Admin / Super Admin, or a user with VIEW_ALL_DISTRIBUTORS: every dealer
//   - everybody else: dealers assigned (ledgers.employee_under or an additional employee) to him or to anybody below him
//     in the reporting line (users.reporting_under, user.model.getSubordinateIds)
// The access comes from the existing permission model (Permission.getUserAccess), the same one
// the permission middleware uses.
//
// is_mine on each dealer = assigned to the logged-in user himself (primary or additional employee). The app allows
// Visit / Order / Payment only for these (the forms list the user's own assigned ledgers).
const Permission = require("../models/permission.model");
const userModel = require("../models/user.model");
const dealers = require("../models/dealerList.model");
const { VIEW_ALL_DISTRIBUTORS } = require("../middleware/ledgerAccess.middleware");
const db = require("../config/db"); // NEW — Party Details
const ledgerModel = require("../models/ledger.model"); // NEW
const ledgerSummary = require("../models/ledger-report/partyLedgerReportSummary"); // NEW
const { isLedgerAssignedTo } = require("../utils/ledgerAssignment"); // NEW — several employees per ledger
const ledgerStatus = require("../services/ledger/ledgerStatus"); // NEW (stock-ledger)
const ledgerProfile = require("../services/ledger/ledgerProfile"); // NEW (stock-ledger)

// { access, seesAll, userIds } for the logged-in user; null when the account is inactive
const resolveScope = async (req) => {
  const access = req.access || (await Permission.getUserAccess(req.user.id));
  if (!access || !access.isActive) return null;
  const seesAll = access.isAdmin || access.codes.has(VIEW_ALL_DISTRIBUTORS);
  const userIds = seesAll ? null : (await userModel.getSubordinateIds(req.user.id)).map(Number);
  return { access, seesAll, userIds };
};

// NEW (Dec 2026)
const positiveId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};
// NEW (Dec 2026): null = no period; { from, to }; { error }
const readPeriod = (q) => {
  const from = String(q.summary_from || "").trim();
  const to = String(q.summary_to || "").trim();
  if (!from && !to) return null;
  const re = /^\d{4}-\d{2}-\d{2}$/;
  const valid = (d) => re.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
  if (!valid(from) || !valid(to)) return { error: "Choose a valid period (from and to dates)" };
  if (from > to) return { error: "The period's start date is after its end date" };
  if ((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 > 1100) {
    return { error: "The period can be at most 3 years" };
  }
  return { from, to };
};

const istToday = () => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
};

const inactive = (res) =>
  res.status(403).json({
    success: false,
    message: "Your account is not active. Please contact admin.",
  });

exports.getDealerList = async (req, res) => {
  try {
    const scope = await resolveScope(req);
    if (!scope) return inactive(res);

    const search = String(req.query.search || "").trim().slice(0, 100);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);

     const requested = String(req.query.balance_type || "").toLowerCase();
    // CHANGED (Dec 2026): + "overdue" (dealers with overdue bills, highest first)
    const balanceType = ["debit", "credit", "overdue"].includes(requested) ? requested : "";
    // NEW (Dec 2026): State / District filters (ledgers.state_id / district_id)
    const stateId = positiveId(req.query.state_id);
    const districtId = positiveId(req.query.district_id);

    // NEW (Dec 2026): summary date filter (summary_from / summary_to, YYYY-MM-DD): the tiles show
    // the activity of that period; the dealer list is not changed
    const period = readPeriod(req.query);
    if (period && period.error) return res.status(400).json({ success: false, message: period.error });

    const result = await dealers.listDealers({
      userIds: scope.userIds, search, balanceType, page, limit, stateId, districtId, today: istToday(), period,
    });
    const me = Number(req.user.id);

    return res.status(200).json({
      success: true,
      message: "Dealer list fetched successfully",
      data: {
        items: result.items.map((d) => ({
          ...d,
          is_mine: Number(d.officer_id) === me || (d.additional_employee_ids || []).includes(me),
        })),
        summary: result.summary,
        period_summary: result.period_summary || null, // NEW (Dec 2026): summary date filter
        pagination: result.pagination,
        scope: scope.seesAll ? "ALL" : "TEAM",
      },
    });
  } catch (error) {
    console.error("getDealerList Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch dealer list",
      error: error.message,
    });
  }
};

// NEW (Dec 2026): GET /dealer-list/filters?state_id=  -> State / District options (with counts)
// of the dealers this user may see (same scope as the list)
exports.getDealerFilters = async (req, res) => {
  try {
    const scope = await resolveScope(req);
    if (!scope) return inactive(res);
    const data = await dealers.listLocationFilters({ userIds: scope.userIds, stateId: positiveId(req.query.state_id) });
    return res.status(200).json({ success: true, message: "Dealer filters fetched successfully", data });
  } catch (error) {
    console.error("getDealerFilters Error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch dealer filters" });
  }
};

// Visits made to one dealer. The route checks the dealer itself (allowOwnLedgerOr);
// the visits shown are the user's own + his team's (everybody's for admin / view-all),
// the same rule as the Follow-ups list.
exports.getDealerVisits = async (req, res) => {
  try {
    const ledgerId = Number(req.params.ledger_id);
    if (!Number.isInteger(ledgerId) || ledgerId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid dealer" });
    }
    const scope = await resolveScope(req);
    if (!scope) return inactive(res);

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const result = await dealers.listDealerVisits({ ledgerId, userIds: scope.userIds, page, limit });

    // can_open: the existing visit detail API (GET /my-visits/:id) opens only the user's own
    // visits, or any visit for ADMIN / SUPER_ADMIN (same role check as that controller)
    const me = Number(req.user.id);
    const roleAdmin = ["ADMIN", "SUPER_ADMIN"].includes(req.user.role);
    return res.status(200).json({
      success: true,
      message: "Dealer visits fetched successfully",
      data: {
        items: result.items.map((v) => ({ ...v, can_open: roleAdmin || Number(v.user_id) === me })),
        pagination: result.pagination,
      },
    });
  } catch (error) {
    console.error("getDealerVisits Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch dealer visits",
      error: error.message,
    });
  }
};

exports._resolveScope = resolveScope;

// NEW — GET /dealer-list/:ledger_id/party-details  ("View Party Details" in the menu)
// The route checks the dealer itself (allowOwnLedgerOr), exactly like History.
// Everything comes from the existing ledger record and the existing balance /
// overdue logic (partyLedgerReportSummary.getPartyBalanceFigures); nothing is
// calculated differently here.
const clean = (v) => (v === null || v === undefined ? "" : String(v).trim());
const money = (v) => Math.round((Number(v) || 0) * 100) / 100;

exports.getPartyDetails = async (req, res) => {
  try {
    const ledgerId = Number(req.params.ledger_id);
    if (!Number.isInteger(ledgerId) || ledgerId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid dealer" });
    }
    const scope = await resolveScope(req);
    if (!scope) return inactive(res);

    const l = await ledgerModel.getLedgerByIdModel(db, ledgerId);
    if (!l || !l.id) {
      return res.status(404).json({ success: false, message: "Party not found" });
    }
    const figures = await ledgerSummary.getPartyBalanceFigures(ledgerId);
    const isMine = await isLedgerAssignedTo(db, ledgerId, req.user.id); // primary or additional

    // NEW (stock-ledger): status, profile completion (same calculation as the CRM) and
    // whether this user may change the status from the APK
    const access = req.access || (await Permission.getUserAccess(req.user.id));
    const canChangeStatus = !!access && (access.isAdmin || access.codes.has("MANAGE_LEDGER_STATUS"));
    const status = l.ledger_status || "ACTIVE";
    const profile = await ledgerProfile.getProfile(db, ledgerId);

    const phones = [];
    for (const v of [l.contact, l.responsible_person_contact]) {
      for (const part of clean(v).split(/[\/,;|]+/)) {
        const digits = part.replace(/[^\d+]/g, "");
        if (digits.replace(/\D/g, "").length >= 6 && !phones.includes(digits)) phones.push(digits);
      }
    }
    const address = [l.address, l.landmark, l.geo_village_name, l.tehsil || l.geo_tehsil_name,
      l.location, l.district || l.geo_district_name, l.crm_state || l.state || l.geo_state_name,
      l.crm_pincode || l.pincode]
      .map(clean)
      .filter((v, i, a) => v && a.findIndex((x) => x.toLowerCase() === v.toLowerCase()) === i)
      .join(", ");

    return res.status(200).json({
      success: true,
      message: "Party details fetched successfully",
      data: {
        ledger_id: l.id,
        party_name: clean(l.ledger_name),
        firm_name: clean(l.firm_name) || clean(l.mailing_name),
        mailing_name: clean(l.mailing_name),
        contact_person: clean(l.customer_name) || clean(l.responsible_person_name),
        responsible_person: clean(l.responsible_person_name),
        mobile_numbers: phones,
        email: clean(l.firm_email),
        gst_no: clean(l.gst_no),
        gst_type: clean(l.firm_gstn_type),
        pan_no: clean(l.pan_no) || clean(l.firm_pan),
        firm_type: clean(l.firm_type),
        address,
        state: clean(l.geo_state_name) || clean(l.crm_state) || clean(l.state),
        district: clean(l.geo_district_name) || clean(l.district),
        tehsil: clean(l.geo_tehsil_name) || clean(l.tehsil),
        pincode: clean(l.crm_pincode) || clean(l.pincode),
        account_group: clean(l.group_name),
        account_sub_group: clean(l.sub_group_name),
        officer_name: clean(l.employee_under_name),
        is_mine: isMine,
        credit_limit: money(l.credit_limit),
        credit_days: Number(l.default_credit_period) || 0,
        seed_licence_no: clean(l.seed_licence_no),
        fertilizer_licence_no: clean(l.fert_licence_no),
        pesticide_licence_no: clean(l.pest_licence_no),
        // NEW (stock-ledger)
        transport_name: clean(l.transport_name),
        transport_name_1: clean(l.transport_name),
        transport_name_2: clean(l.transport_name_2),
        ledger_status: status,
        ledger_status_label: ledgerStatus.labelOf(status),
        ledger_status_remarks: clean(l.ledger_status_remarks),
        can_order: status === "ACTIVE",
        can_change_status: canChangeStatus,
        profile,
        // existing accounting figures (see getPartyBalanceFigures)
        ledger_balance: figures.ledger_balance,
        balance_type: figures.balance_type,
        credit_balance: figures.credit_balance,
        outstanding_balance: figures.outstanding_balance,
        overdue_amount: figures.overdue_amount,
        overdue_bills: figures.overdue_bills,
      },
    });
  } catch (error) {
    console.error("getPartyDetails Error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch party details" });
  }
};

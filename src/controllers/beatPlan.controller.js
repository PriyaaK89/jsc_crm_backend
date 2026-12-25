const model = require("../models/beatPlan.model");
const rpt = require("../models/beatReport.model");
const hist = require("../models/beatHistory.model");
const D = require("../utils/beatDates");
const Leave = require("../models/leaveRequest.model");
const areaModel = require("../models/beatArea.model"); // NEW (Package C)
const beatAccess = require("../utils/beatAccess"); // NEW (Package C)
const auth = require("../models/beatAuthorization.model"); // NEW (Package U): the employee's assigned areas
// NEW (Package V): employee self-service beats - Beat Plan (APK) access, activity log + notifications
const Permission = require("../models/permission.model");
const { APK } = require("../utils/marketingAccess");
const activity = require("../models/beatActivity.model");

// ------------------------------------------------------------------
//  RULES (change here if your company policy changes)
// ------------------------------------------------------------------
const MIN_DAYS_TO_SUBMIT = 1; // employee may submit with just 1-2-3 days planned
const MAX_WEEKS_AHEAD = 2; // can plan current week + next 2 weeks
const EDITABLE = ["DRAFT", "REJECTED"];
// day states on an APPROVED plan that the employee may still change
const OPEN_DAY_STATES = ["PENDING", "REJECTED", "RESUBMIT_REQUIRED"];

// ------------------------------------------------------------------
//  small helpers
// ------------------------------------------------------------------
class HttpError extends Error {
  // CHANGED (Package U): optional `data` ({ code, ... }) is sent with the error; without it the
  // response is exactly as before
  constructor(status, message, data = null) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ success: false, message: err.message, ...(err.data ? { data: err.data } : {}) });
    }
    // NEW (Package U): area authorisation errors of models/beatAuthorization.model.js
    if (err instanceof auth.AuthError) {
      const data = {};
      for (const k of ["code", "area", "territory_id"]) if (err[k] !== undefined) data[k] = err[k];
      return res.status(err.status).json({ success: false, message: err.message, ...(Object.keys(data).length ? { data } : {}) });
    }
    console.error("BEAT PLAN ERROR:", err);
    return res
      .status(500)
      .json({ success: false, message: "Something went wrong" });
  }
};
// today's date as yyyy-MM-dd in IST (Asia/Kolkata)
const todayYmd = () =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
const ok = (res, data, message = "OK", status = 200) =>
  res.status(status).json({ success: true, message, data });

const toId = (value, label = "id") => {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `Invalid ${label}`);
  return n;
};

const toAmount = (value, label) => {
  if (value === undefined || value === null || value === "") return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new HttpError(400, `${label} must be a number, 0 or more`);
  }
  return Math.round(n * 100) / 100;
};

const toCount = (value, label) => {
  if (value === undefined || value === null || value === "") return 0;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new HttpError(400, `${label} must be a whole number, 0 or more`);
  }
  return n;
};

const clean = (value, max) => {
  const s = String(value ?? "").trim();
  return s.length > max ? s.slice(0, max) : s;
};

// ------------------------------------------------------------------
//  notifications (a failed notification must never break the real action)
// ------------------------------------------------------------------
const fmtDate = (d) => {
  const [y, m, day] = String(d).split("-");
  return `${day}-${m}-${y}`;
};
const weekLabel = (plan) => `${fmtDate(plan.week_start)} to ${fmtDate(plan.week_end)}`;

const notify = (userIds, payload) =>
  model
    .addNotification(userIds, payload)
    .catch((e) => console.error("BEAT NOTIFY ERROR:", e));

const clearPending = (planId) =>
  model
    .clearActionNotifications(planId)
    .catch((e) => console.error("BEAT NOTIFY CLEAR ERROR:", e));

// ------------------------------------------------------------------
//  response builder  (what the Flutter app receives)
// ------------------------------------------------------------------
// can the logged-in employee open / change this day?
//  - own DRAFT / REJECTED plan: every future day
//  - own APPROVED plan: only EMPTY days (new days) or his own PENDING / REJECTED added days
const canEditDay = (plan, viewerId, date, row, today) => {
  if (viewerId !== plan.user_id) return false;
  if (date < today) return false;
  if (EDITABLE.includes(plan.status)) return true;
  if (plan.status === "APPROVED") {
    return !row || OPEN_DAY_STATES.includes(row.amend_status);
  }
  return false;
};

// CHANGED (Package T, 22 Dec 2026): opts.canAct = the viewer manages this employee's plan from
// the CRM (Admin / reporting chain, request names the employee); the buttons then work for him
// as for the owner. Without it (every APK call) the payload is exactly as before.
const buildPlanPayload = async (plan, viewerId, opts = {}) => {
  const editorId = opts.canAct ? plan.user_id : viewerId;
  const owner = await model.getUserForPlan(plan.user_id);
  const holidays = await model.getHolidaySet(plan.week_start, plan.week_end);
  const rows = await model.getPlanDays(plan.id);
  const byDate = new Map(rows.map((r) => [r.plan_date, r]));
  const changes = await rpt.getActiveChangesForPlan(plan.id);
  const changeByDate = new Map(changes.map((c) => [c.plan_date, c]));

  const today = D.todayIST();
  const days = [];
  const offDays = [];

  for (const date of D.weekDates(plan.week_start)) {
    const reason = D.nonWorkingReason(date, owner && owner.week_off, holidays);
    if (reason) {
      offDays.push({ date, weekday: D.weekdayName(date), reason });
      continue;
    }
    const r = byDate.get(date);
    const change = changeByDate.get(date);
    days.push({
      date,
      weekday: D.weekdayName(date),
      is_planned: !!r,
      beat_id: r ? r.beat_id : null,
      beat_name: r ? r.beat_name : null,
      is_new_location: r ? r.beat_source === "ADHOC" : false,
      purpose: r ? r.purpose || "" : "",
      sales_target: r ? Number(r.sales_target) : 0,
      collection_target: r ? Number(r.collection_target) : 0,
      abs_target: r ? Number(r.abs_target) : 0,
      new_dealer_target: r ? Number(r.new_dealer_target) : 0,
      remark: r ? r.remark || "" : "",
      amend_status: r ? r.amend_status || "" : "",
      amend_remark: r ? r.amend_remark || "" : "",
      can_edit: canEditDay(plan, editorId, date, r, today),
      resubmission_required: !!r && r.amend_status === "RESUBMIT_REQUIRED",
      change_request: change
        ? {
            id: change.id,
            revision_status: change.revision_status,
            original_beat_id: change.original_beat_id,
            original_beat_name: change.original_beat_name || "",
            requested_beat_id: change.requested_beat_id,
            requested_beat_name: change.requested_beat_name || "",
            reason: change.reason,
            manager_remark: change.manager_remark || "",
          }
        : null,
    });
  }

  const totals = rows.reduce(
    (t, r) => ({
      sales: t.sales + Number(r.sales_target),
      collection: t.collection + Number(r.collection_target),
      abs: t.abs + Number(r.abs_target),
      new_dealers: t.new_dealers + Number(r.new_dealer_target),
    }),
    { sales: 0, collection: 0, abs: 0, new_dealers: 0 },
  );

  const daysPlanned = days.filter((d) => d.is_planned).length;

  // the manager this plan goes to (shown before the employee submits)
  let routeTo = null;
  const routeId =
    plan.approver_id ||
    (owner && (owner.reporting_under || owner.approver_id)) ||
    null;
  if (routeId && routeId !== plan.user_id) {
    const m = await model.getUserForPlan(routeId);
    if (m) routeTo = { id: m.id, name: m.name, job_role: m.job_role };
  }

  const isOwner = editorId === plan.user_id;
  const editable = isOwner && EDITABLE.includes(plan.status);

  return {
    id: plan.id,
    user_id: plan.user_id,
    user_name: plan.user_name,
    week_start: plan.week_start,
    week_end: plan.week_end,
    status: plan.status,
    approver: plan.approver_id
      ? {
          id: plan.approver_id,
          name: plan.approver_name,
          job_role: plan.approver_role,
        }
      : null,
    route_to: routeTo,
    submitted_at: plan.submitted_at,
    decided_at: plan.decided_at,
    manager_remark: plan.manager_remark,
    days_planned: daysPlanned,
    total_days: days.length,
    totals,
    can_edit: editable,
    can_submit: editable && daysPlanned >= MIN_DAYS_TO_SUBMIT,
    can_withdraw: isOwner && plan.status === "SUBMITTED",         // NEW (Package T)
    managed_for_employee: !!opts.canAct && viewerId !== plan.user_id, // NEW (Package T)
    has_pending_amendments: rows.some((r) => r.amend_status === "PENDING"),
    resubmit_days: rows.filter((r) => r.amend_status === "RESUBMIT_REQUIRED").length,
    days,
    off_days: offDays,
  };
};

// Who is the manager that should approve this employee's plan?
const resolveApproverId = async (employee) => {
  const id = employee.reporting_under || employee.approver_id || null;
  return id && id !== employee.id ? id : null;
};

// owner, manager (approver) or anybody above in the reporting chain
const canViewPlan = async (viewerId, plan) => {
  if (viewerId === plan.user_id || viewerId === plan.approver_id) return true;
  const subordinateIds = await model.getSubordinateIds(viewerId);
  return subordinateIds.includes(plan.user_id);
};

const loadPlan = async (planId) => {
  const plan = await model.getPlanById(planId);
  if (!plan) throw new HttpError(404, "Beat plan not found");
  return plan;
};

// ------------------------------------------------------------------ NEW (Package T, 22 Dec 2026)
// Weekly plans of an employee managed from the CRM. Allowed: the employee himself (as before),
// Admin / Super Admin, or anybody above the employee in the reporting chain (the people who
// can approve his plans). The request must name the employee (employee_id in the body or the
// query string); the APK never does, so every APK call keeps the owner-only rules.
// Approval is unchanged: a submitted plan goes to the employee's reporting manager.
const requestedEmployeeId = (req) => {
  const raw = (req.body && req.body.employee_id) ?? (req.query && req.query.employee_id);
  if (raw === undefined || raw === null || raw === "") return null;
  return toId(raw, "employee_id");
};

const isAdminUser = async (req) => {
  if (["ADMIN", "SUPER_ADMIN"].includes(req.user.role)) return true;
  const access = await beatAccess.getBeatAccess(req.user.id);
  return !!access.isAdmin;
};

const canActForEmployee = async (req, employeeId) => {
  if (employeeId === req.user.id) return true;
  if (await isAdminUser(req)) return true;
  const team = await model.getSubordinateIds(req.user.id);
  return team.includes(employeeId);
};

// whose plans this request is about: the named employee (checked) or the logged-in user
const planOwnerOf = async (req) => {
  const id = requestedEmployeeId(req);
  if (id === null || id === req.user.id) return req.user.id;
  const u = await model.getUserForPlan(id);
  if (!u) throw new HttpError(404, "Employee not found");
  if (!(await canActForEmployee(req, id))) {
    throw new HttpError(403, "You cannot manage this employee's beat plans");
  }
  return id;
};

// may the logged-in user change this plan? the owner, or (request naming the owner) Admin /
// reporting chain. Returns { canAct } for buildPlanPayload.
const assertPlanActor = async (req, plan) => {
  if (plan.user_id === req.user.id) return { canAct: false };
  const named = requestedEmployeeId(req);
  if (named === plan.user_id && (await canActForEmployee(req, plan.user_id))) return { canAct: true };
  throw new HttpError(403, "This is not your plan");
};

// day edits are also allowed on an APPROVED plan (new days that need approval)
// CHANGED (Package T): (req, planId); the actor check is assertPlanActor
const loadDayEditablePlan = async (req, planId) => {
  const plan = await loadPlan(planId);
  plan._actor = await assertPlanActor(req, plan);
  if (![...EDITABLE, "APPROVED"].includes(plan.status)) {
    throw new HttpError(
      409,
      "A plan waiting for approval cannot be edited. Withdraw it first.",
    );
  }
  return plan;
};

const loadEditablePlan = async (req, planId) => {
  const plan = await loadPlan(planId);
  plan._actor = await assertPlanActor(req, plan);
  if (!EDITABLE.includes(plan.status)) {
    throw new HttpError(
      409,
      `A ${plan.status.toLowerCase()} plan cannot be edited. Withdraw it first or raise a beat change request.`,
    );
  }
  return plan;
};

// ------------------------------------------------------------------
//  BEATS
// ------------------------------------------------------------------

// GET /beats/my   -> beats the logged-in user can pick in Day Plan
exports.getMyBeats = wrap(async (req, res) => {
  // CHANGED (Package T): ?employee_id= -> that employee's beats (Admin / reporting chain)
  const rows = await model.getBeatsForUser(await planOwnerOf(req));
  const data = rows.map((b) => ({
    id: b.id,
    name: b.name,
    market_area: b.market_area,
    district: b.district,
    parties_count: Number(b.parties_count) || 0,
    total_km: Number(b.total_km) || 0,
    is_new_location: b.source === "ADHOC",
    contact_mobile: b.contact_mobile,
  }));
  return ok(res, data);
});

// POST /beats/location  -> "+ ADD & SELECT LOCATION" on the Day Plan screen
// body: { name, market_area, contact_mobile }
exports.addLocation = wrap(async (req, res) => {
  const me = req.user.id;
  const name = clean(req.body.name, 150);
  const marketArea = clean(req.body.market_area, 150);
  const mobile = clean(req.body.contact_mobile, 15);

  if (name.length < 2) throw new HttpError(400, "Location / party name is required");
  if (mobile && !/^\d{10}$/.test(mobile)) {
    throw new HttpError(400, "Contact mobile must be 10 digits");
  }

  const id = await model.createBeat({
    name,
    marketArea,
    totalKm: 0,
    assignedUserId: me,
    source: "ADHOC",
    contactMobile: mobile,
    createdBy: me,
  });

  return ok(
    res,
    {
      id,
      name,
      market_area: marketArea || null,
      parties_count: 0,
      total_km: 0,
      is_new_location: true,
      contact_mobile: mobile || null,
    },
    "Location added",
    201,
  );
});

// ------------------------------------------------------------------
//  MANAGE BEATS  (Package C, Dec 2026: permission based + area based)
// ------------------------------------------------------------------
// Access (utils/beatAccess.js, checked here for every request):
//   Admin / Super Admin                    -> every beat, any employee
//   VIEW_BEATS / CREATE_BEAT / EDIT_BEAT   -> beats of the own team (user + everybody below him)
//   MANAGE_BEATS                           -> all three
// A beat may carry Tehsils (beat_areas, several Districts). Its parties must then lie in those
// Tehsils (models/beatArea.model.js); parties are optional. A beat without Tehsils is a classic
// beat and keeps the old rule (parties of the manager's team, at least one party).
// The weekly plan submission / approval workflow is not touched by any of this.

const makeErr = (status, message) => new HttpError(status, message);

// Admin: every active user; others: the own team (includes the user)
const beatScope = async (me, access) => ({
  all: !!access.isAdmin,
  team: access.isAdmin ? await areaModel.getAllActiveUserIds() : await model.getSubordinateIds(me),
});

const parseBeatBody = (body) => {
  const name = clean(body.name, 150);
  if (name.length < 2) throw new HttpError(400, "Beat name is required");
  return {
    name,
    marketArea: clean(body.market_area, 150),
    district: clean(body.district, 100),
    totalKm: toAmount(body.total_km, "Total km"),
  };
};

// returns null when the field is missing (= "keep existing parties")
const parsePartyIds = (value) => {
  if (!Array.isArray(value)) return null;
  return [...new Set(value.map((p) => toId(p, "party id")))];
};

// areas: [{ district_id, tehsil_id }] -> validated list; null when the field is missing (= keep)
// (Package C form; used before SQL U1 exactly as before)
const parseAreas = async (value) => {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) throw new HttpError(400, "areas must be a list");
  if (value.length > 60) throw new HttpError(400, "A beat can have at most 60 tehsils");
  const list = value.map((a) => ({
    district_id: a && a.district_id ? toId(a.district_id, "district_id") : null,
    tehsil_id: toId(a && a.tehsil_id, "tehsil_id"),
  }));
  if (list.length && !(await areaModel.hasAreaSchema())) {
    throw new HttpError(409, "Area-based beats are not installed yet. Please run SQL C1 first.");
  }
  try {
    return await areaModel.resolveAreas(list);
  } catch (e) {
    if (e.status) throw new HttpError(e.status, e.message);
    throw e;
  }
};

// ------------------------------------------------------------------ NEW (Package U): beat areas
// Request item (new form):  { territory_id | null, level: "district" | "tehsil" | "village",
//                             district_id, tehsil_id?, village_id? }
// Request item (old form):  { district_id, tehsil_id }  (older APKs; treated as a tehsil, its
//                             source = the employee's grant that holds it)
// An item equal to one of the beat's active LEGACY rows (same tehsil, no territory) keeps that
// row exactly as it is. Every other item becomes a STANDARD row and must lie in the assigned
// employee's areas (models/beatAuthorization.model.js); a parent held only in part becomes the
// held children; overlapping items are folded.
const MAX_BEAT_AREAS = 300;
const parseAreaSelection = (value) => {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) throw new HttpError(400, "areas must be a list");
  if (value.length > MAX_BEAT_AREAS) throw new HttpError(400, `A beat can have at most ${MAX_BEAT_AREAS} areas`);
  return value.map((a) => {
    const item = a || {};
    const oldForm = item.level === undefined || item.level === null || item.level === "";
    const level = oldForm ? "tehsil" : String(item.level).toLowerCase();
    if (!["district", "tehsil", "village"].includes(level)) throw new HttpError(400, "level must be district, tehsil or village");
    const out = {
      level,
      territory_id: item.territory_id ? toId(item.territory_id, "territory_id") : null,
      district_id: item.district_id ? toId(item.district_id, "district_id") : null,
      tehsil_id: item.tehsil_id ? toId(item.tehsil_id, "tehsil_id") : null,
      village_id: item.village_id ? toId(item.village_id, "village_id") : null,
      auto_source: oldForm,
    };
    if (level === "district" && !out.district_id) throw new HttpError(400, "Invalid district_id");
    if (level === "tehsil" && !out.tehsil_id) throw new HttpError(400, "Invalid tehsil_id");
    if (level === "village" && !out.village_id) throw new HttpError(400, "Invalid village_id");
    return out;
  });
};

// selection -> what to save. Before SQL U1: the Package C tehsil list (unchanged behaviour).
// { v2, standardRows, keepLegacyIds, legacyRows, folded, legacyAreas (v1 only) }
const resolveBeatAreas = async (selection, assignedUserId, beatId = null) => {
  if (!(await areaModel.hasAreaV2())) {
    const legacyAreas = await parseAreas(selection.map((s) => ({ district_id: s.district_id, tehsil_id: s.tehsil_id })));
    return { v2: false, legacyAreas, standardRows: [], keepLegacyIds: [], legacyRows: [], folded: [] };
  }
  const current = beatId ? await areaModel.getBeatAreaRows(beatId) : [];
  const legacyActive = current.filter((r) => r.rule === "LEGACY");
  const standardActive = current.filter((r) => r.rule === "STANDARD");
  const keepLegacyIds = [];
  const rest = [];
  for (const s of selection) {
    const leg = !s.territory_id && s.level === "tehsil"
      ? legacyActive.find((r) => r.tehsil_id === s.tehsil_id && (!s.district_id || r.district_id === s.district_id))
      : null;
    if (leg) {
      if (!keepLegacyIds.includes(leg.id)) keepLegacyIds.push(leg.id);
      continue;
    }
    // an unchanged STANDARD row sent back without its source (old form) keeps its source
    if (!s.territory_id && s.auto_source) {
      const same = standardActive.find((r) => r.level === s.level && r.tehsil_id === s.tehsil_id
        && (r.village_id || null) === (s.village_id || null));
      if (same && same.territory_id) {
        rest.push({ ...s, territory_id: same.territory_id, auto_source: false });
        continue;
      }
    }
    rest.push(s);
  }
  const grants = await auth.getGrants(assignedUserId);
  const { rows, folded } = rest.length ? await auth.normaliseBeatAreas(grants, rest) : { rows: [], folded: [] };
  // a STANDARD row may not repeat a kept LEGACY tehsil
  const keptTehsils = new Set(legacyActive.filter((r) => keepLegacyIds.includes(r.id)).map((r) => r.tehsil_id));
  const standardRows = rows.filter((r) => !(r.level === "tehsil" && keptTehsils.has(r.tehsil_id)));
  const legacyRows = legacyActive.filter((r) => keepLegacyIds.includes(r.id));
  return { v2: true, standardRows, keepLegacyIds, legacyRows, folded, legacyAreas: null };
};

// the area context used by the party checks: LEGACY tehsils (old rule) + STANDARD rows
const areaContextOf = (resolved) => {
  if (!resolved) return null;
  if (!resolved.v2) return { legacyTehsilIds: (resolved.legacyAreas || []).map((a) => a.tehsil_id), standardRows: [] };
  return {
    legacyTehsilIds: resolved.legacyRows.map((r) => r.tehsil_id).filter(Boolean),
    standardRows: resolved.standardRows,
  };
};
const areaContextOfRows = (rows) => ({
  legacyTehsilIds: rows.filter((r) => r.rule !== "STANDARD" && r.tehsil_id).map((r) => r.tehsil_id),
  standardRows: rows.filter((r) => r.rule === "STANDARD"),
});
const hasAreas = (ctx) => !!ctx && (ctx.legacyTehsilIds.length > 0 || ctx.standardRows.length > 0);

// start / end point of the route (free text, like Market / Area)
const parseStartEnd = (body) => ({
  startPoint: clean(body.start_point, 150),
  endPoint: clean(body.end_point, 150),
});
const wantsStartEnd = (body) => body.start_point !== undefined || body.end_point !== undefined;

// text columns kept filled for every older screen / report that reads beats.district / market_area
const areaText = (areas, base) => {
  if (!areas || !areas.length) return base;
  const districts = [...new Set(areas.map((a) => a.district_name).filter(Boolean))].join(", ");
  // CHANGED (Package U): village / tehsil names of every level (a whole district adds none)
  const tehsils = [...new Set(areas.map((a) => a.village_name || a.tehsil_name).filter(Boolean))].join(", ");
  return {
    ...base,
    district: base.district || clean(districts, 100),
    marketArea: base.marketArea || clean(tehsils, 150),
  };
};

const conflictError = (conflicts) => {
  const c = conflicts[0];
  const more = conflicts.length > 1 ? ` (and ${conflicts.length - 1} more)` : "";
  return new HttpError(409, `${c.party_name} is already in beat "${c.beat_name}"${more}`);
};

// Classic beat: parties of the manager's team (Admin: any party). Area beat: parties lying in its
// Tehsils. In both cases a party may sit in only ONE active beat (shared distributors excepted).
// CHANGED (Package U): `areas` is an area context { legacyTehsilIds, standardRows } (or, as
// before, a list of tehsil areas). A beat with only LEGACY tehsils keeps the old rule exactly (all
// parties must lie in its tehsils). A beat with STANDARD areas: parties of the team (Admin: any);
// a distributor whose ledger HAS an area must lie in the beat's areas; retailers / farmers are the
// user's explicit choice (their location is not guessed). Parties matched by the beat's LEGACY
// tehsils stay allowed as before.
const validateParties = async (partyIds, scope, excludeBeatId, assignedUserId = null, areas = null) => {
  if (!partyIds.length) return;

  const ctx = Array.isArray(areas)
    ? { legacyTehsilIds: areas.map((a) => a.tehsil_id).filter(Boolean), standardRows: [] }
    : areas;

  if (ctx && ctx.standardRows.length) {
    let others = partyIds;
    if (ctx.legacyTehsilIds.length) {
      const outsideLegacy = new Set((await areaModel.partiesOutsideAreas(partyIds, ctx.legacyTehsilIds)).map((r) => Number(r.id)));
      others = partyIds.filter((id) => outsideLegacy.has(id));
    }
    if (others.length && !scope.all) {
      const inTeam = await model.countPartiesInScope(others, scope.team);
      if (inTeam !== others.length) throw new HttpError(400, "Some parties do not belong to your team");
    }
    if (others.length) {
      const out = await areaModel.distributorsOutsideRows(others, ctx.standardRows);
      if (out.length) {
        const more = out.length > 1 ? ` (and ${out.length - 1} more)` : "";
        throw new HttpError(400, `${out[0].name}${more}: the distributor's ledger area is outside the beat's areas`, {
          code: "PARTY_OUTSIDE_BEAT_AREA",
        });
      }
    }
  } else if (ctx && ctx.legacyTehsilIds.length) {
    const tehsilIds = ctx.legacyTehsilIds;
    const inArea = await areaModel.countPartiesInAreas(partyIds, tehsilIds);
    if (inArea !== partyIds.length) {
      const outside = await areaModel.partiesOutsideAreas(partyIds, tehsilIds);
      const first = outside[0] ? outside[0].name : "Some parties";
      const more = outside.length > 1 ? ` (and ${outside.length - 1} more)` : "";
      throw new HttpError(400, `${first}${more} ${outside.length > 1 ? "are" : "is"} not in the selected tehsils`);
    }
  } else if (!scope.all) {
    const inTeam = await model.countPartiesInScope(partyIds, scope.team);
    if (inTeam !== partyIds.length) {
      throw new HttpError(400, "Some parties do not belong to your team");
    }
  }

  const conflicts = await model.findPartyConflicts(partyIds, excludeBeatId, assignedUserId);
  if (conflicts.length) throw conflictError(conflicts);
};

const loadManagedBeat = async (me, beatId, access) => {
  const beat = await model.getBeatById(beatId);
  if (!beat || beat.source !== "MASTER") {
    throw new HttpError(404, "Beat not found");
  }
  const scope = await beatScope(me, access);
  if (!scope.all && beat.created_by !== me && !scope.team.includes(beat.assigned_user_id)) {
    throw new HttpError(403, "This beat is not in your team");
  }
  return { beat, team: scope.team, scope };
};

// ------------------------------------------------------------------
//  NEW (Package V): employee self-service beats
//  * every employee with Beat Plan (APK) access may create beats FOR HIMSELF from his own assigned
//    areas (at least one area; parties optional) - no beat permission needed
//  * a "self-created" beat is one whose creator is the assigned employee (beats.created_by =
//    beats.assigned_user_id). The employee and every manager above him (reporting chain) may edit,
//    deactivate and activate it without beat permissions; they cannot reassign it
//  * users WITH the beat permissions keep exactly the Package C / U behaviour
//  * only after SQL U1 (the areas must come from the employee's assigned areas); before U1 the
//    permission rules stay exactly as they were
// ------------------------------------------------------------------
const isSelfBeat = (beat) => !!beat && Number(beat.created_by) === Number(beat.assigned_user_id);

// Beat Plan (APK) access - the Marketing department has it automatically
const hasBeatPlanFeature = async (userId) => {
  const a = await Permission.getUserAccess(userId);
  return !!a && !!a.isActive && (!!a.isAdmin || a.codes.has(APK.BEAT_PLAN));
};

const selfServiceEnabled = async (userId) => (await areaModel.hasAreaV2()) && (await hasBeatPlanFeature(userId));

// the beat permission `need`, or self-service. Returns { access, self } - self = true means the
// user has no beat permission for `need` and acts through self-service only.
const accessOrSelf = async (me, need) => {
  const access = await beatAccess.getBeatAccess(me);
  if (access[need]) return { access, self: false };
  if (await selfServiceEnabled(me)) return { access, self: true };
  return { access: await beatAccess.requireBeatAccess(me, need, makeErr), self: false }; // 403 as before
};

// own team = the user and everybody under him (any depth)
const selfScope = async (me) => ({ all: false, team: await model.getSubordinateIds(me) });

// a self-created beat of the user or of somebody under him
const loadSelfBeat = async (me, beatId) => {
  const beat = await model.getBeatById(beatId);
  if (!beat || beat.source !== "MASTER") throw new HttpError(404, "Beat not found");
  const scope = await selfScope(me);
  if (!isSelfBeat(beat) || !scope.team.includes(Number(beat.assigned_user_id))) {
    throw new HttpError(403, "You can change only beats that you, or employees under you, created for themselves", {
      code: "NOT_SELF_BEAT",
    });
  }
  return { beat, team: scope.team, scope };
};

// what the beat looks like (stored in the activity log, shown in the notification)
const beatSnapshot = async (beatId) => {
  const b = await model.getBeatById(beatId);
  if (!b) return null;
  const areas = mapAreas(await areaModel.getAreas(beatId));
  const parties = await model.getBeatParties(beatId);
  return {
    name: b.name,
    is_active: !!b.is_active,
    assigned_user_id: b.assigned_user_id,
    areas: areas.map((a) => a.label),
    coverage: coverageSummary(areas),
    party_count: parties.length,
  };
};

const actorKindOf = async (actorId, employeeId) => {
  if (Number(actorId) === Number(employeeId)) return "EMPLOYEE";
  const access = await beatAccess.getBeatAccess(actorId);
  if (access.isAdmin) return "ADMIN";
  const upline = await activity.getUplineIds(employeeId);
  return upline.includes(Number(actorId)) ? "MANAGER" : "OTHER";
};

const ACTION_TEXT = { CREATED: "created", EDITED: "edited", DEACTIVATED: "deactivated", ACTIVATED: "activated" };

// log + notify an action on a self-created beat (before or after the action). Never fails the request.
const reportSelfBeat = async ({ action, actorId, before, beatId, wasSelf, employeeId }) => {
  try {
    const beat = await model.getBeatById(beatId);
    if (!beat) return;
    if (!wasSelf && !isSelfBeat(beat)) return;
    const employee = Number(employeeId || beat.assigned_user_id);
    const after = await beatSnapshot(beatId);
    const actorKind = await actorKindOf(actorId, employee);
    await activity.record({ beatId, employeeId: employee, actorId, actorKind, action, beatName: beat.name, before, after });

    const [actorName, employeeName] = await Promise.all([activity.getUserName(actorId), activity.getUserName(employee)]);
    const who = actorKind === "EMPLOYEE" ? actorName : `${actorName} (${actorKind === "MANAGER" ? "manager" : actorKind === "ADMIN" ? "admin" : "office"})`;
    const areaPart = after && after.areas.length ? `${after.areas.length} area${after.areas.length === 1 ? "" : "s"}` : "no areas";
    const partyPart = after ? `${after.party_count} part${after.party_count === 1 ? "y" : "ies"}` : "";
    const message = actorKind === "EMPLOYEE"
      ? `${who} ${ACTION_TEXT[action]} his own beat "${beat.name}" (${areaPart}, ${partyPart}).`
      : `${who} ${ACTION_TEXT[action]} the beat "${beat.name}" of ${employeeName} (${areaPart}, ${partyPart}).`;
    const recipients = await activity.recipientsFor(employee);
    await model.addNotification(recipients, {
      planId: null,
      refId: beatId,
      type: `EBEAT_${action}`,
      title: `Beat ${ACTION_TEXT[action]}: ${beat.name}`,
      message: after && after.coverage ? `${message} Coverage: ${after.coverage}` : message,
    });
  } catch (e) {
    console.error("SELF BEAT REPORT ERROR:", e.message);
  }
};

// a beat that is used in a plan waiting for approval cannot be moved / switched off
const guardPendingUses = async (beatId, today) => {
  const pending = await model.countPendingFutureUses(beatId, today);
  if (pending > 0) {
    throw new HttpError(
      409,
      `${pending} submitted plan(s) are waiting for approval and use this beat. Approve or reject them first.`,
    );
  }
};

// a party is a CUSTOMER row: distributor / retailer / farmer
const partyRow = (p, beatInfo, audit = null) => ({
  id: p.id,
  type: p.type || "",
  name: p.display_name || p.name || "",
  person: p.person || "",
  location: [p.area, p.town, p.district].filter(Boolean).join(", "),
  contact: p.contact || "",
  owner_name: p.owner_name || "",
  in_beat_id: beatInfo ? beatInfo.beat_id : null,
  in_beat_name: beatInfo ? beatInfo.beat_name : "",
  // NEW (Package C): who put the party in the beat (null for parties added before SQL C1)
  ...(audit
    ? { added_by: audit.added_by, added_by_name: audit.added_by_name, added_at: audit.added_at }
    : {}),
});

const mapAreas = (areas) =>
  (areas || []).map((a) => ({
    district_id: a.district_id,
    district_name: a.district_name,
    tehsil_id: a.tehsil_id,
    tehsil_name: a.tehsil_name,
    // NEW (Package U)
    id: a.id === undefined ? null : a.id,
    level: a.level || "tehsil",
    village_id: a.village_id === undefined ? null : a.village_id,
    village_name: a.village_name || "",
    territory_id: a.territory_id === undefined ? null : a.territory_id,
    territory_name: a.territory_name || "",
    rule: a.rule || "LEGACY",
    status: a.status || "OK",
    label: auth.labelOf({ ...a, level: a.level || "tehsil" }),
  }));

// NEW (Package U): "Jaipur (whole district); Ajmer: Kishangarh, Beawar; Tonk / Malpura: 2 villages"
const coverageSummary = (areas) => {
  if (!areas || !areas.length) return "";
  const byDistrict = new Map();
  for (const a of areas) {
    const k = a.district_name || String(a.district_id);
    if (!byDistrict.has(k)) byDistrict.set(k, { whole: false, tehsils: [], villages: new Map() });
    const d = byDistrict.get(k);
    if ((a.level || "tehsil") === "district") d.whole = true;
    else if ((a.level || "tehsil") === "tehsil") d.tehsils.push(a.tehsil_name || a.tehsil_id);
    else {
      const t = a.tehsil_name || String(a.tehsil_id);
      d.villages.set(t, (d.villages.get(t) || 0) + 1);
    }
  }
  return [...byDistrict.entries()].map(([name, d]) => {
    if (d.whole) return `${name} (whole district)`;
    const parts = [...d.tehsils.map(String)];
    for (const [t, n] of d.villages) parts.push(`${t}: ${n} village${n === 1 ? "" : "s"}`);
    return `${name}: ${parts.join(", ")}`;
  }).join("; ");
};

// NEW (Package U): beat areas with their status for the beat's employee
const annotateAreas = async (areas, assignedUserId, grantsCache = null) => {
  if (!areas || !areas.length || !(await areaModel.hasAreaV2())) return areas || [];
  let grants = grantsCache ? grantsCache.get(Number(assignedUserId)) : null;
  if (!grants) {
    grants = assignedUserId ? await auth.getGrants(assignedUserId) : [];
    if (grantsCache) grantsCache.set(Number(assignedUserId), grants);
  }
  return auth.annotateBeatRows(grants, areas);
};

const mapBeat = (b, parties = null, extra = {}) => ({
  id: b.id,
  name: b.name,
  market_area: b.market_area || "",
  district: b.district || "",
  total_km: Number(b.total_km) || 0,
  parties_count: Number(b.parties_count) || 0,
  assigned_user_id: b.assigned_user_id,
  assigned_user_name: b.assigned_user_name || "",
  assigned_role: b.assigned_role || "",
  created_by_name: b.created_by_name || "",
  is_active: !!b.is_active,
  // NEW (Package C)
  areas: mapAreas(extra.areas),
  is_area_based: !!(extra.areas && extra.areas.length),
  // NEW (Package U)
  territories: [...new Map((extra.areas || []).filter((a) => a.territory_id)
    .map((a) => [a.territory_id, { id: a.territory_id, name: a.territory_name || "" }])).values()],
  has_legacy_areas: (extra.areas || []).some((a) => (a.rule || "LEGACY") === "LEGACY"),
  coverage_summary: coverageSummary(extra.areas),
  start_point: (extra.startEnd && extra.startEnd.start_point) || "",
  end_point: (extra.startEnd && extra.startEnd.end_point) || "",
  // NEW (Package V): the assigned employee created it himself
  self_created: isSelfBeat(b),
  ...(parties ? { parties } : {}),
});

const beatPayload = async (beatId) => {
  const [beat, parties, areaMap, startEnd, audit] = await Promise.all([
    model.getBeatById(beatId),
    model.getBeatParties(beatId),
    areaModel.getAreasForBeats([beatId]),
    areaModel.getStartEnd([beatId]),
    areaModel.getPartyAudit(beatId),
  ]);
  return mapBeat(
    beat,
    parties.map((p) => partyRow(p, null, audit.get(Number(p.id)) || { added_by: null, added_by_name: "", added_at: null })),
    {
      // CHANGED (Package U): with each area's status for the beat's employee
      areas: await annotateAreas(areaMap.get(Number(beatId)) || [], beat.assigned_user_id),
      startEnd: startEnd.get(Number(beatId)),
    },
  );
};

// GET /team   -> is the user a manager + the people he can assign beats to
// NEW (Package C): + can_manage_beats / beat_permissions (what Manage Beats may show).
// Admin, and a user with beat permissions but no reports, get the people they may assign to.
exports.getTeam = wrap(async (req, res) => {
  const me = req.user.id;
  const access = await beatAccess.getBeatAccess(me);
  const isAdmin = access.isAdmin || ["ADMIN", "SUPER_ADMIN"].includes(req.user.role);
  const beatInfo = {
    can_manage_beats: !!access.view,
    beat_permissions: beatAccess.beatPermissionsPayload(access),
    area_beats_installed: await areaModel.hasAreaSchema(),
    // NEW (Package U): SQL U1 run -> areas come from the employee's territories / assigned areas
    territory_beats_installed: await areaModel.hasAreaV2(),
    // NEW (Package V): "My Own Beats" - create beats for himself from his own assigned areas
    self_beats_enabled: await selfServiceEnabled(me),
    me: await (async () => {
      const [u] = await model.getUsersByIds([me]);
      return u ? { id: u.id, name: u.name, job_role: u.job_role || "", is_self: true } : { id: me, name: "", job_role: "", is_self: true };
    })(),
  };
  const reports = await model.getDirectSubordinates(me);
  const isManager = reports.length > 0;

  let ids = [];
  if (access.isAdmin && (access.create || access.edit)) ids = await areaModel.getAllActiveUserIds();
  else if (isManager || access.create || access.edit) ids = await model.getSubordinateIds(me); // includes the manager

  if (!isManager && !ids.length) {
    return ok(res, { is_manager: false, is_admin: isAdmin, members: [], ...beatInfo });
  }
  const rows = await model.getUsersByIds(ids);
  const members = rows.map((u) => ({
    id: u.id,
    name: u.name,
    job_role: u.job_role || "",
    is_self: u.id === me,
  }));
  return ok(res, { is_manager: isManager, is_admin: isAdmin, members, ...beatInfo });
});

// GET /beats/managed?status=active|inactive|all&assigned_user_id=&search=
exports.listManagedBeats = wrap(async (req, res) => {
  const me = req.user.id;
  // CHANGED (Package V): without VIEW_BEATS -> self-service list (own beats + self-created beats of
  // employees under him); ?own=1 gives the same list to everybody ("My Own Beats")
  const { access, self } = await accessOrSelf(me, "view");
  const ownOnly = self || req.query.own === "1" || req.query.own === "true";

  const status = ["active", "inactive", "all"].includes(req.query.status)
    ? req.query.status
    : "active";
  const assignedUserId = req.query.assigned_user_id
    ? toId(req.query.assigned_user_id, "assigned_user_id")
    : null;

  const scope = ownOnly ? await selfScope(me) : await beatScope(me, access);
  let rows = await model.listManagedBeats({
    teamIds: scope.team,
    createdBy: me,
    status,
    assignedUserId,
    search: clean(req.query.search, 100),
    allBeats: scope.all,
  });
  if (ownOnly) rows = rows.filter((b) => isSelfBeat(b) && scope.team.includes(Number(b.assigned_user_id)));
  const ids = rows.map((b) => b.id);
  const [areaMap, startEnd] = await Promise.all([areaModel.getAreasForBeats(ids), areaModel.getStartEnd(ids)]);
  // CHANGED (Package U): each area with its status for the beat's employee
  const grantsCache = new Map();
  const out = [];
  for (const b of rows) {
    const areas = await annotateAreas(areaMap.get(Number(b.id)) || [], b.assigned_user_id, grantsCache);
    out.push(mapBeat(b, null, { areas, startEnd: startEnd.get(Number(b.id)) }));
  }
  return ok(res, out);
});

// GET /beats/:id   -> one beat with its parties (Admin: any beat, with who added each party)
exports.getManagedBeat = wrap(async (req, res) => {
  const me = req.user.id;
  // CHANGED (Package V): self-service users may open their own / their team's self-created beats
  const { access, self } = await accessOrSelf(me, "view");
  const beatId = toId(req.params.id, "beat id");
  if (self) await loadSelfBeat(me, beatId);
  else await loadManagedBeat(me, beatId, access);
  return ok(res, await beatPayload(beatId));
});

// POST /beats   body: { name, market_area, district, total_km, assigned_user_id,
//                       party_ids: [] (optional), areas: [{ district_id, tehsil_id }] (optional),
//                       start_point, end_point }
exports.createBeat = wrap(async (req, res) => {
  const me = req.user.id;
  // CHANGED (Package V): without CREATE_BEAT -> self-service (a beat for himself only)
  const { access, self } = await accessOrSelf(me, "create");
  const scope = self ? await selfScope(me) : await beatScope(me, access);

  const assignedUserId = req.body.assigned_user_id
    ? toId(req.body.assigned_user_id, "assigned_user_id")
    : me;
  if (self && assignedUserId !== me) {
    throw new HttpError(403, "You can create beats only for yourself", { code: "SELF_ONLY" });
  }
  if (self && !(await auth.getGrants(me)).length) {
    throw new HttpError(400, "No area is assigned to you. Ask your manager to assign your areas first.", {
      code: "NO_ASSIGNED_AREA",
    });
  }
  if (!scope.team.includes(assignedUserId)) {
    throw new HttpError(403, "You can assign beats only to your own team", { code: "EMPLOYEE_NOT_IN_TEAM" });
  }

  // CHANGED (Package U): the areas must lie in the ASSIGNED employee's areas (not the creator's)
  const selection = parseAreaSelection(req.body.areas) || [];
  const resolved = await resolveBeatAreas(selection, assignedUserId, null);
  const areaRowsForText = resolved.v2 ? resolved.standardRows : resolved.legacyAreas || [];
  const areas = areaRowsForText;
  const base = areaText(areaRowsForText, parseBeatBody(req.body));

  const partyIds = parsePartyIds(req.body.party_ids) || [];
  // NEW (Package V): a self-service beat needs at least one of his assigned areas (parties optional)
  if (self && !areas.length) {
    throw new HttpError(400, "Select at least one of your assigned areas", { code: "SELF_BEAT_NEEDS_AREA" });
  }
  // parties are optional; a beat needs at least its tehsils or one party
  if (!partyIds.length && !areas.length) {
    throw new HttpError(400, "Select the tehsils of the beat or at least one party");
  }
  await validateParties(partyIds, scope, null, assignedUserId, areaContextOf(resolved));

  const startEnd = parseStartEnd(req.body);
  const saveStartEnd = wantsStartEnd(req.body) && (await areaModel.hasStartEnd());

  const id = await model.createBeat({
    ...base,
    assignedUserId,
    source: "MASTER",
    createdBy: me,
    partyIds,
    inTx: async (conn, beatId) => {
      if (resolved.v2) {
        if (resolved.standardRows.length) {
          await areaModel.saveBeatAreas(conn, beatId, { standardRows: resolved.standardRows, keepLegacyIds: [] }, me);
        }
      } else if (areas.length) {
        await areaModel.replaceAreas(conn, beatId, areas, me);
      }
      if (saveStartEnd) await areaModel.saveStartEnd(conn, beatId, startEnd);
    },
  });

  // NEW (Package V): an employee's own beat -> activity log + notifications (never fails the save)
  if (assignedUserId === me) await reportSelfBeat({ action: "CREATED", actorId: me, before: null, beatId: id, wasSelf: true });

  const payload = await beatPayload(id);
  if (resolved.folded.length) payload.folded = resolved.folded; // NEW (Package U)
  return ok(res, payload, "Beat created", 201);
});

// PUT /beats/:id   same body as create. Also used to REASSIGN (change assigned_user_id).
// areas missing = keep the beat's tehsils; areas [] = make it a classic beat again.
exports.updateBeat = wrap(async (req, res) => {
  const me = req.user.id;
  // CHANGED (Package V): without EDIT_BEAT -> a self-created beat of himself / of somebody under him
  const { access, self } = await accessOrSelf(me, "edit");
  const beatId = toId(req.params.id, "beat id");
  const { beat, scope } = self ? await loadSelfBeat(me, beatId) : await loadManagedBeat(me, beatId, access);
  const wasSelf = isSelfBeat(beat);
  const before = wasSelf ? await beatSnapshot(beatId) : null;

  const assignedUserId = req.body.assigned_user_id
    ? toId(req.body.assigned_user_id, "assigned_user_id")
    : beat.assigned_user_id;
  if (self && assignedUserId !== Number(beat.assigned_user_id)) {
    throw new HttpError(403, "A beat the employee created for himself cannot be reassigned here", { code: "SELF_NO_REASSIGN" });
  }
  if (!scope.team.includes(assignedUserId)) {
    throw new HttpError(403, "You can assign beats only to your own team", { code: "EMPLOYEE_NOT_IN_TEAM" });
  }

  // CHANGED (Package U): areas missing = keep every row as it is; given = LEGACY rows sent back
  // are kept unchanged, everything else must lie in the assigned employee's areas; rows not sent
  // back are soft-removed (history kept)
  const selection = parseAreaSelection(req.body.areas);
  const resolved = selection === null ? null : await resolveBeatAreas(selection, assignedUserId, beatId);
  const currentRows = await areaModel.getAreas(beatId);
  const newAreas = resolved === null
    ? null
    : resolved.v2 ? [...resolved.legacyRows, ...resolved.standardRows] : resolved.legacyAreas;
  const areas = newAreas === null ? currentRows : newAreas;
  const ctx = resolved === null
    ? ((await areaModel.hasAreaV2()) ? areaContextOfRows(currentRows) : { legacyTehsilIds: currentRows.map((a) => a.tehsil_id), standardRows: [] })
    : areaContextOf(resolved);
  const base = areaText(areas, parseBeatBody(req.body));
  // NEW (Package W): the forms no longer have Total KM - not sent = keep the saved value
  if (req.body.total_km === undefined) base.totalKm = Number(beat.total_km) || 0;
  // NEW (Package V): a self-service beat keeps at least one area
  if (self && !areas.length) {
    throw new HttpError(400, "Keep at least one of the employee's assigned areas", { code: "SELF_BEAT_NEEDS_AREA" });
  }

  const partyIds = parsePartyIds(req.body.party_ids);
  if (partyIds) {
    if (!partyIds.length && !areas.length) {
      throw new HttpError(400, "Select the tehsils of the beat or at least one party");
    }
    await validateParties(partyIds, scope, beatId, assignedUserId, ctx);
  } else {
    const existing = await model.getBeatParties(beatId);
    const ids = existing.map((p) => p.id);
    if (newAreas !== null && newAreas.length && ids.length) {
      // tehsils changed, parties kept: they must still lie in the new tehsils
      await validateParties(ids, scope, beatId, assignedUserId, ctx);
    } else if (assignedUserId !== beat.assigned_user_id) {
      // reassigned with the same parties: a shared distributor must not end up twice for the new employee
      const conflicts = await model.findPartyConflicts(ids, beatId, assignedUserId);
      if (conflicts.length) throw conflictError(conflicts);
    }
  }

  const today = D.todayIST();
  const reassigned = assignedUserId !== beat.assigned_user_id;
  if (reassigned) await guardPendingUses(beatId, today);

  const startEnd = parseStartEnd(req.body);
  const saveStartEnd = wantsStartEnd(req.body) && (await areaModel.hasStartEnd());
  const saveAreas = newAreas !== null && (await areaModel.hasAreaSchema());

  await model.updateBeat(beatId, {
    ...base,
    assignedUserId,
    partyIds,
    updatedBy: me,
    inTx: async (conn, id) => {
      if (saveAreas) {
        if (resolved.v2) {
          await areaModel.saveBeatAreas(conn, id, { standardRows: resolved.standardRows, keepLegacyIds: resolved.keepLegacyIds }, me);
        } else {
          await areaModel.replaceAreas(conn, id, newAreas, me);
        }
      }
      if (saveStartEnd) await areaModel.saveStartEnd(conn, id, startEnd);
    },
  });

  let message = "Beat updated";
  if (reassigned) {
    const cleared = await model.clearFutureDraftDays(beatId, today);
    message = cleared
      ? `Beat reassigned. ${cleared} upcoming day(s) in the previous employee's draft plans were cleared.`
      : "Beat reassigned";
  }

  // NEW (Package V): log + notify when the beat is (or was) an employee's own beat
  await reportSelfBeat({ action: "EDITED", actorId: me, before, beatId, wasSelf, employeeId: beat.assigned_user_id });

  const payload = await beatPayload(beatId);
  if (resolved && resolved.folded.length) payload.folded = resolved.folded; // NEW (Package U)
  return ok(res, payload, message);
});

// POST /beats/:id/status   body: { is_active: true | false }
exports.setBeatStatus = wrap(async (req, res) => {
  const me = req.user.id;
  // CHANGED (Package V): self-service for self-created beats (see updateBeat)
  const { access, self } = await accessOrSelf(me, "edit");
  const beatId = toId(req.params.id, "beat id");
  const { beat, scope } = self ? await loadSelfBeat(me, beatId) : await loadManagedBeat(me, beatId, access);
  const wasSelf = isSelfBeat(beat);
  const before = wasSelf ? await beatSnapshot(beatId) : null;

  if (typeof req.body.is_active !== "boolean") {
    throw new HttpError(400, "is_active must be true or false");
  }
  const makeActive = req.body.is_active;
  const today = D.todayIST();

  if (!makeActive) {
    await guardPendingUses(beatId, today);
    await model.setBeatActive(beatId, false);
    const cleared = await model.clearFutureDraftDays(beatId, today);
    await reportSelfBeat({ action: "DEACTIVATED", actorId: me, before, beatId, wasSelf }); // NEW (Package V)
    return ok(
      res,
      await beatPayload(beatId),
      cleared
        ? `Beat deactivated. ${cleared} upcoming day(s) in draft plans were cleared.`
        : "Beat deactivated",
    );
  }

  // re-activating: its parties must not be sitting in another active beat now (same checks as
  // before; an area beat checks its tehsils instead of the team)
  const parties = await model.getBeatParties(beatId);
  const rowsNow = await areaModel.getAreas(beatId);
  await validateParties(
    parties.map((p) => p.id),
    scope,
    beatId,
    beat.assigned_user_id,
    // CHANGED (Package U): LEGACY / STANDARD context
    (await areaModel.hasAreaV2()) ? areaContextOfRows(rowsNow) : rowsNow,
  );
  await model.setBeatActive(beatId, true);
  await reportSelfBeat({ action: "ACTIVATED", actorId: me, before, beatId, wasSelf }); // NEW (Package V)
  return ok(res, await beatPayload(beatId), "Beat activated");
});

// GET /parties?assigned_user_id=&search=&exclude_beat_id=&limit=&offset=&tehsil_ids=1,2
//   classic: parties of the manager's team, each flagged if it is already in another beat
//   tehsil_ids given (area beat): parties lying in those tehsils, any owner
exports.searchParties = wrap(async (req, res) => {
  const me = req.user.id;
  const access = await beatAccess.getBeatAccess(me);
  // CHANGED (Package V): self-service users search their own team's parties
  let self = false;
  if (!access.create && !access.edit) {
    if (await selfServiceEnabled(me)) self = true;
    else await beatAccess.requireBeatAccess(me, "create", makeErr);
  }
  const scope = self ? await selfScope(me) : await beatScope(me, access);

  const ownerId = req.query.assigned_user_id
    ? toId(req.query.assigned_user_id, "assigned_user_id")
    : null;
  if (ownerId && !scope.team.includes(ownerId)) {
    throw new HttpError(403, "That employee is not in your team");
  }

  const excludeBeatId = req.query.exclude_beat_id
    ? toId(req.query.exclude_beat_id, "exclude_beat_id")
    : null;
  const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 50);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const search = clean(req.query.search, 100);
  const type = clean(req.query.type, 20).toLowerCase();

  const tehsilIds = String(req.query.tehsil_ids || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => toId(x, "tehsil id"));

  let result;
  if (tehsilIds.length) {
    if (!(await areaModel.hasAreaSchema())) {
      throw new HttpError(409, "Area-based beats are not installed yet. Please run SQL C1 first.");
    }
    if (tehsilIds.length > 60) throw new HttpError(400, "Too many tehsils");
    result = await areaModel.searchAreaParties({ tehsilIds, search, type, limit, offset });
  } else {
    result = await model.searchParties({
      teamIds: scope.team,
      ownerId,
      search,
      type,
      limit,
      offset,
    });
  }
  const { rows, total } = result;

  // with assigned_user_id: a shared distributor already in another assigned employee's beat is
  // NOT shown as taken for this employee
  const beatMap = await model.getPartyBeatMap(
    rows.map((r) => r.id),
    excludeBeatId,
    ownerId,
  );

  return ok(res, {
    total,
    items: rows.map((r) => partyRow(r, beatMap.get(r.id))),
  });
});

// ------------------------------------------------------------------
//  AREA BEAT: parties added directly by the assigned employee (no approval)
// ------------------------------------------------------------------
// The employee the beat is assigned to, or anybody who may edit the beat.
const loadAreaBeatFor = async (me, beatId) => {
  const beat = await model.getBeatById(beatId);
  if (!beat || beat.source !== "MASTER") throw new HttpError(404, "Beat not found");
  const isAssignee = Number(beat.assigned_user_id) === Number(me);
  let editor = false;
  if (!isAssignee) {
    const access = await beatAccess.getBeatAccess(me);
    if (access.edit) {
      const scope = await beatScope(me, access);
      editor = scope.all || beat.created_by === me || scope.team.includes(beat.assigned_user_id);
    }
    if (!editor) throw new HttpError(403, "You can add parties only to your own beat");
  }
  const areas = await areaModel.getAreas(beatId);
  if (!areas.length) {
    throw new HttpError(400, "This beat has no tehsils. Ask your manager to add the party.");
  }
  return { beat, areas, isAssignee };
};

// NEW (Package U): the parties of a beat's areas: LEGACY tehsils by the old rule, STANDARD rows
// (still assigned to the beat's employee) by distributor ledger area only
const searchBeatAreaParties = async (beat, areas, { search, type, limit, offset }) => {
  if (!(await areaModel.hasAreaV2())) {
    return areaModel.searchAreaParties({ tehsilIds: areas.map((a) => a.tehsil_id), search, type, limit, offset });
  }
  const ctx = areaContextOfRows(areas);
  const std = ctx.standardRows.length
    ? auth.effectiveStandardRows(await auth.getGrants(beat.assigned_user_id), ctx.standardRows)
    : [];
  const wantStd = std.length && (!type || type === "distributor");
  if (!ctx.legacyTehsilIds.length) {
    if (!wantStd) return { rows: [], total: 0 };
    return areaModel.listDistributorsInRows(std, { search, limit, offset });
  }
  const leg = await areaModel.searchAreaParties({ tehsilIds: ctx.legacyTehsilIds, search, type, limit: limit + offset, offset: 0 });
  if (!wantStd) return { rows: leg.rows.slice(offset, offset + limit), total: leg.total };
  const d = await areaModel.listDistributorsInRows(std, { search, limit: limit + offset, offset: 0 });
  const have = new Set(leg.rows.map((r) => Number(r.id)));
  const merged = [...leg.rows, ...d.rows.filter((r) => !have.has(Number(r.id)))];
  return { rows: merged.slice(offset, offset + limit), total: leg.total + d.rows.filter((r) => !have.has(Number(r.id))).length };
};

// GET /beats/:id/area-parties?search=&type=&limit=&offset=
//   parties lying in the beat's tehsils; ones already in this or another active beat are flagged
exports.getAreaParties = wrap(async (req, res) => {
  const me = req.user.id;
  const beatId = toId(req.params.id, "beat id");
  const { beat, areas } = await loadAreaBeatFor(me, beatId);
  const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 50);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const { rows, total } = await searchBeatAreaParties(beat, areas, {
    search: clean(req.query.search, 100),
    type: clean(req.query.type, 20).toLowerCase(),
    limit,
    offset,
  });
  const ids = rows.map((r) => r.id);
  const own = new Set((await model.getBeatParties(beatId)).map((p) => Number(p.id)));
  const others = await model.getPartyBeatMap(ids, beatId, beat.assigned_user_id);
  return ok(res, {
    total,
    areas: mapAreas(areas),
    items: rows.map((r) =>
      partyRow(r, own.has(Number(r.id)) ? { beat_id: beat.id, beat_name: beat.name } : others.get(r.id)),
    ),
  });
});

// POST /beats/:id/parties   body: { party_ids: [] }  -> appended at once, no approval
exports.addAreaParties = wrap(async (req, res) => {
  const me = req.user.id;
  const beatId = toId(req.params.id, "beat id");
  const { beat, areas } = await loadAreaBeatFor(me, beatId);
  if (!beat.is_active) throw new HttpError(400, "This beat is not active");

  const partyIds = parsePartyIds(req.body.party_ids) || [];
  if (!partyIds.length) throw new HttpError(400, "Select at least one party");
  if (partyIds.length > 100) throw new HttpError(400, "Add at most 100 parties at a time");

  const own = new Set((await model.getBeatParties(beatId)).map((p) => Number(p.id)));
  const fresh = partyIds.filter((id) => !own.has(id));
  if (!fresh.length) throw new HttpError(409, "These parties are already in this beat");

  // CHANGED (Package U): LEGACY tehsils -> the old rule; STANDARD rows -> only parties the area
  // list offers (distributors by ledger area of a still-assigned area)
  if ((await areaModel.hasAreaV2()) && areas.some((a) => a.rule === "STANDARD")) {
    const ctx = areaContextOfRows(areas);
    const std = auth.effectiveStandardRows(await auth.getGrants(beat.assigned_user_id), ctx.standardRows);
    const legacyOut = ctx.legacyTehsilIds.length
      ? new Set((await areaModel.partiesOutsideAreas(fresh, ctx.legacyTehsilIds)).map((r) => Number(r.id)))
      : new Set(fresh);
    for (const id of fresh.filter((x) => legacyOut.has(x))) {
      if (!std.length || !(await areaModel.isDistributorInRows(id, std))) {
        throw new HttpError(400, "Only distributors whose ledger lies in the beat's areas can be added here. Ask your manager for other parties.", {
          code: "PARTY_OUTSIDE_BEAT_AREA",
        });
      }
    }
    const conflicts = await model.findPartyConflicts(fresh, beatId, beat.assigned_user_id);
    if (conflicts.length) throw conflictError(conflicts);
  } else {
    await validateParties(fresh, { all: true, team: [] }, beatId, beat.assigned_user_id, areas);
  }
  const added = await areaModel.appendParties(beatId, fresh, me);

  return ok(
    res,
    await beatPayload(beatId),
    `${added.length} ${added.length === 1 ? "party" : "parties"} added to ${beat.name}`,
    201,
  );
});

// GET /reports/unmatched-parties?district_id=&limit=&offset=
//   read-only: parties of a District whose area / town text matches none of its Tehsils
//   (Admin: everybody's; others with beat access: own team's)
exports.unmatchedAreaParties = wrap(async (req, res) => {
  const me = req.user.id;
  const access = await beatAccess.requireBeatAccess(me, "view", makeErr);
  const districtId = toId(req.query.district_id, "district_id");
  const scope = await beatScope(me, access);
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const r = await areaModel.unmatchedParties({
    districtId,
    scopeIds: scope.all ? null : scope.team,
    limit,
    offset,
  });
  if (!r) throw new HttpError(404, "District not found");
  return ok(res, { district: r.district, total: r.total, items: r.rows.map((p) => partyRow(p, null)) });
});

// ------------------------------------------------------------------
//  NEW (Package U): AREAS FOR CREATE / EDIT BEAT (CRM + APK, the same rules)
// ------------------------------------------------------------------
// The employee whose areas are shown: ?employee_id= (default: me). He must be in my team scope
// (me, my reporting chain; Admin / Super Admin: anybody), and I need create or edit beat access.
const areaEmployeeOf = async (req) => {
  const me = req.user.id;
  const access = await beatAccess.getBeatAccess(me);
  // CHANGED (Package V): self-service users see their own areas and those of employees under them
  let self = false;
  if (!access.create && !access.edit) {
    if (await selfServiceEnabled(me)) self = true;
    else await beatAccess.requireBeatAccess(me, "create", makeErr);
  }
  if (!(await areaModel.hasAreaV2())) {
    throw new HttpError(409, "Territory beats are not installed yet. Please run SQL U1 first.", { code: "NOT_INSTALLED" });
  }
  const employeeId = req.query.employee_id ? toId(req.query.employee_id, "employee_id") : me;
  const scope = self ? await selfScope(me) : await beatScope(me, access);
  if (!scope.team.includes(employeeId)) {
    throw new HttpError(403, "That employee is not in your team", { code: "EMPLOYEE_NOT_IN_TEAM" });
  }
  return employeeId;
};

// ------------------------------------------------------------------
//  NEW (Package V): GET /beats/activity  - beats employees created for themselves and every change
//  to them. Admin / Super Admin: every employee; everybody else: himself and the employees under him.
//  ?employee_id=&action=CREATED|EDITED|DEACTIVATED|ACTIVATED&from=YYYY-MM-DD&to=YYYY-MM-DD&search=&limit=&offset=
// ------------------------------------------------------------------
exports.listBeatActivity = wrap(async (req, res) => {
  const me = req.user.id;
  if (!(await activity.hasActivityLog())) {
    throw new HttpError(409, "The employee beat activity list is not installed yet. Please run SQL V1 first.", { code: "NOT_INSTALLED" });
  }
  const access = await beatAccess.getBeatAccess(me);
  const isAdmin = access.isAdmin || ["ADMIN", "SUPER_ADMIN"].includes(req.user.role);
  const employeeIds = isAdmin ? null : await model.getSubordinateIds(me);
  const employeeId = req.query.employee_id ? toId(req.query.employee_id, "employee_id") : null;
  if (employeeId && employeeIds && !employeeIds.includes(employeeId)) {
    throw new HttpError(403, "That employee is not in your team", { code: "EMPLOYEE_NOT_IN_TEAM" });
  }
  const action = String(req.query.action || "").trim().toUpperCase();
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const filters = {
    employeeIds,
    employeeId,
    action: activity.ACTIONS.includes(action) ? action : null,
    from: req.query.from || null,
    to: req.query.to || null,
    search: clean(req.query.search, 100),
  };
  const [out, counts] = await Promise.all([
    activity.list({ ...filters, limit, offset }),
    activity.countsByAction({ employeeIds: employeeId ? [employeeId] : employeeIds, from: filters.from, to: filters.to }),
  ]);
  return ok(res, { items: out.rows, total: out.total, counts, limit, offset });
});

// ?territory_id=<id> | unnamed
const sourceOf = (req) => {
  const raw = String(req.query.territory_id || "").trim();
  if (!raw) throw new HttpError(400, "territory_id is required (a territory id or 'unnamed')");
  return raw === "unnamed" ? null : toId(raw, "territory_id");
};

const sourceGrantsOf = (grants, territoryId) => {
  const list = auth.grantsOfSource(grants, territoryId);
  if (!list.length) {
    throw territoryId
      ? new HttpError(409, "This territory is not assigned to the employee (any more)", { code: "TERRITORY_NOT_HELD" })
      : new HttpError(404, "The employee has no unnamed assigned areas");
  }
  return list;
};

// GET /areas/sources?employee_id=
exports.areaSources = wrap(async (req, res) => {
  const employeeId = await areaEmployeeOf(req);
  const grants = await auth.getGrants(employeeId);
  const employee = await model.getUserForPlan(employeeId);
  const { sources, unnamed } = auth.listSources(grants);
  return ok(res, {
    employee: employee ? { id: employeeId, name: employee.name || "" } : { id: employeeId, name: "" },
    sources,
    unnamed,
  });
});

// GET /areas/tree?employee_id=&territory_id=<id>|unnamed
exports.areaTree = wrap(async (req, res) => {
  const employeeId = await areaEmployeeOf(req);
  const territoryId = sourceOf(req);
  const grants = await auth.getGrants(employeeId);
  const tree = await auth.buildTree(sourceGrantsOf(grants, territoryId));
  return ok(res, { territory_id: territoryId, ...tree });
});

// GET /areas/villages?employee_id=&territory_id=&tehsil_id=&search=&limit=&offset=
exports.areaVillages = wrap(async (req, res) => {
  const employeeId = await areaEmployeeOf(req);
  const territoryId = sourceOf(req);
  const tehsilId = toId(req.query.tehsil_id, "tehsil_id");
  const grants = await auth.getGrants(employeeId);
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const out = await auth.listVillages(sourceGrantsOf(grants, territoryId), tehsilId, {
    search: clean(req.query.search, 100),
    limit,
    offset,
  });
  return ok(res, { territory_id: territoryId, ...out });
});

// ------------------------------------------------------------------
//  NEW (Package U): LEGACY BEATS (rows saved before SQL U1) and their explicit conversion
// ------------------------------------------------------------------
// GET /beats/legacy   -> beats with active LEGACY rows in my scope (Admin: all)
exports.listLegacyBeats = wrap(async (req, res) => {
  const me = req.user.id;
  const access = await beatAccess.requireBeatAccess(me, "view", makeErr);
  if (!(await areaModel.hasAreaV2())) return ok(res, []);
  const scope = await beatScope(me, access);
  const rows = await model.listManagedBeats({
    teamIds: scope.team,
    createdBy: me,
    status: "all",
    assignedUserId: null,
    search: "",
    allBeats: scope.all,
  });
  const areaMap = await areaModel.getAreasForBeats(rows.map((b) => b.id));
  const grantsCache = new Map();
  const out = [];
  for (const b of rows) {
    const areas = areaMap.get(Number(b.id)) || [];
    const legacy = areas.filter((a) => a.rule === "LEGACY");
    if (!legacy.length) continue;
    const annotated = await annotateAreas(legacy, b.assigned_user_id, grantsCache);
    const matched = await areaModel.searchAreaParties({
      tehsilIds: legacy.map((a) => a.tehsil_id), search: "", type: "", limit: 1, offset: 0,
    });
    const manager = b.assigned_user_id ? await model.getUserForPlan(b.assigned_user_id) : null;
    out.push({
      ...mapBeat(b, null, { areas: annotated }),
      legacy_tehsils: legacy.length,
      legacy_outside_assigned: annotated.filter((a) => a.status === "OUTSIDE_ASSIGNED").length,
      matched_parties: matched.total,
      manager_id: manager ? manager.reporting_under || null : null,
    });
  }
  return ok(res, out);
});

// the legacy rows of a beat + what the old rule matches + what can be kept (preview / convert)
const conversionFacts = async (beat) => {
  const areas = await areaModel.getAreas(beat.id);
  const legacy = areas.filter((a) => a.rule === "LEGACY");
  if (!legacy.length) throw new HttpError(400, "This beat has no legacy areas", { code: "NO_LEGACY_AREAS" });
  const grants = beat.assigned_user_id ? await auth.getGrants(beat.assigned_user_id) : [];
  const tehsils = legacy.map((a) => {
    const g = auth.coveringGrant(grants, { ...a, level: "tehsil" });
    return {
      area_id: a.id,
      district_id: a.district_id,
      district_name: a.district_name,
      tehsil_id: a.tehsil_id,
      tehsil_name: a.tehsil_name,
      keepable: !!g,
      source_territory_id: g ? g.territory_id : null,
      source_name: g ? g.territory_name || "Unnamed assigned areas" : "",
    };
  });
  const matched = await areaModel.searchAreaParties({
    tehsilIds: legacy.map((a) => a.tehsil_id), search: "", type: "", limit: 1000, offset: 0,
  });
  const own = new Set((await model.getBeatParties(beat.id)).map((p) => Number(p.id)));
  const others = await model.getPartyBeatMap(matched.rows.map((r) => r.id), beat.id, beat.assigned_user_id);
  const parties = matched.rows.map((r) => ({
    ...partyRow(r, others.get(r.id)),
    already_in_beat: own.has(Number(r.id)),
  }));
  return { areas, legacy, tehsils, parties, matchedTotal: matched.total, own };
};

// GET /beats/:id/convert-preview
exports.convertPreview = wrap(async (req, res) => {
  const me = req.user.id;
  const access = await beatAccess.requireBeatAccess(me, "edit", makeErr);
  const beatId = toId(req.params.id, "beat id");
  const { beat } = await loadManagedBeat(me, beatId, access);
  if (!(await areaModel.hasAreaV2())) throw new HttpError(409, "Please run SQL U1 first.", { code: "NOT_INSTALLED" });
  const f = await conversionFacts(beat);
  return ok(res, {
    beat: { id: beat.id, name: beat.name, assigned_user_id: beat.assigned_user_id },
    tehsils: f.tehsils,
    matched_parties: f.parties,
    matched_total: f.matchedTotal,
    explicit_parties: f.own.size,
    now:
      `Today a party may be visited on this beat when it is one of its ${f.own.size} parties, or when its ` +
      `district + area/town text matches one of its ${f.legacy.length} tehsils (${f.matchedTotal} parties match now).`,
    after:
      "After conversion: its parties (the ones you keep + the ones you add now), plus distributors whose ledger lies " +
      "in the tehsils you keep (only while they stay assigned to the employee). The text rule is no longer used.",
  });
});

// POST /beats/:id/convert   { keep_tehsil_ids: [], add_party_ids: [], remark }
exports.convertBeat = wrap(async (req, res) => {
  const me = req.user.id;
  const access = await beatAccess.requireBeatAccess(me, "edit", makeErr);
  const beatId = toId(req.params.id, "beat id");
  const { beat } = await loadManagedBeat(me, beatId, access);
  if (!(await areaModel.hasAreaV2())) throw new HttpError(409, "Please run SQL U1 first.", { code: "NOT_INSTALLED" });
  const f = await conversionFacts(beat);

  const keep = parsePartyIds(req.body.keep_tehsil_ids) || [];
  const add = parsePartyIds(req.body.add_party_ids) || [];
  const keepable = new Map(f.tehsils.filter((t) => t.keepable).map((t) => [t.tehsil_id, t]));
  for (const id of keep) {
    if (!keepable.has(id)) {
      throw new HttpError(400, "A tehsil you want to keep is not in the employee's assigned areas", { code: "AREA_NOT_AUTHORISED" });
    }
  }
  const matchedIds = new Set(f.parties.map((p) => Number(p.id)));
  for (const id of add) {
    if (!matchedIds.has(id)) throw new HttpError(400, "Only parties listed in the preview can be added here");
  }
  const fresh = add.filter((id) => !f.own.has(id));
  const conflicts = await model.findPartyConflicts(fresh, beatId, beat.assigned_user_id);
  if (conflicts.length) throw conflictError(conflicts);
  if (!keep.length && !fresh.length && !f.own.size && f.areas.every((a) => a.rule === "LEGACY")) {
    throw new HttpError(400, "Keep at least one tehsil or add at least one party, or the beat would have nothing left", {
      code: "EMPTY_AFTER_CONVERSION",
    });
  }

  const standardKeep = f.areas
    .filter((a) => a.rule === "STANDARD")
    .map((a) => ({ ...a }));
  for (const id of keep) {
    const t = keepable.get(id);
    standardKeep.push({
      level: "tehsil",
      district_id: t.district_id,
      tehsil_id: t.tehsil_id,
      village_id: null,
      territory_id: t.source_territory_id,
    });
  }
  const result = await areaModel.withTx(async (conn) => {
    const saved = await areaModel.saveBeatAreas(conn, beatId, { standardRows: standardKeep, keepLegacyIds: [] }, me);
    const added = fresh.length ? await areaModel.appendPartiesTx(conn, beatId, fresh, me) : [];
    return { ...saved, parties_added: added.length };
  });
  const remark = clean(req.body.remark, 255);
  return ok(
    res,
    { ...(await beatPayload(beatId)), conversion: { ...result, legacy_removed: f.legacy.length, remark } },
    `Beat converted: ${f.legacy.length} legacy tehsil(s) moved to history, ${keep.length} kept under the new rules, ${result.parties_added} part${result.parties_added === 1 ? "y" : "ies"} added`,
  );
});

// ------------------------------------------------------------------
//  WEEKLY PLAN  (employee side)
// ------------------------------------------------------------------

// GET /plans   -> my recent plans + which week is "current"
exports.listMyPlans = wrap(async (req, res) => {
  // CHANGED (Package T): ?employee_id= -> that employee's plans (Admin / reporting chain)
  const me = await planOwnerOf(req);
  const today = D.todayIST();
  const currentWeekStart = D.weekStartOf(today);

  const rows = await model.listMyPlans(me);
  const owner = await model.getUserForPlan(me);

  const plans = [];
  for (const p of rows) {
    const holidays = await model.getHolidaySet(p.week_start, p.week_end);
    const totalDays = D.weekDates(p.week_start).filter(
      (d) => !D.nonWorkingReason(d, owner && owner.week_off, holidays),
    ).length;

    plans.push({
      id: p.id,
      week_start: p.week_start,
      week_end: p.week_end,
      status: p.status,
      days_planned: Number(p.days_planned) || 0,
      total_days: totalDays,
      resubmit_days: Number(p.resubmit_days) || 0,
      manager_remark: p.manager_remark,
    });
  }

  return ok(res, {
    current_week: {
      week_start: currentWeekStart,
      week_end: D.weekEndOf(currentWeekStart),
    },
    plans,
  });
});

// POST /plans   body: { week_start? }   (any date inside the week is fine)
// -> opens the plan for that week. Creates an empty DRAFT if there is none.
exports.openPlan = wrap(async (req, res) => {
  // CHANGED (Package T): body.employee_id -> open / create that employee's plan
  const actorId = req.user.id;
  const me = await planOwnerOf(req);
  const canAct = me !== actorId;
  const today = D.todayIST();
  const currentWeekStart = D.weekStartOf(today);

  const given = req.body.week_start || today;
  if (!D.isValidDate(given)) throw new HttpError(400, "week_start must be YYYY-MM-DD");

  const weekStart = D.weekStartOf(given);
  if (weekStart < currentWeekStart) {
    throw new HttpError(400, "You cannot create a plan for a past week");
  }
  if (weekStart > D.addDays(currentWeekStart, 7 * MAX_WEEKS_AHEAD)) {
    throw new HttpError(
      400,
      `You can plan only up to ${MAX_WEEKS_AHEAD} weeks ahead`,
    );
  }

  let plan = await model.findPlanByWeek(me, weekStart);
  let created = false;

  if (!plan) {
    try {
      const id = await model.createPlan({
        userId: me,
        weekStart,
        weekEnd: D.weekEndOf(weekStart),
      });
      await model.addLog(id, "CREATED", actorId, canAct ? "Created from the CRM for the employee" : undefined);
      plan = await model.getPlanById(id);
      created = true;
    } catch (err) {
      // two taps at the same time -> unique key (user_id, week_start)
      if (err && err.code === "ER_DUP_ENTRY") {
        plan = await model.findPlanByWeek(me, weekStart);
      } else {
        throw err;
      }
    }
  }

  return ok(
    res,
    await buildPlanPayload(plan, actorId, { canAct }),
    created ? "Plan created" : "Plan loaded",
    created ? 201 : 200,
  );
});

// GET /plans/:id
exports.getPlan = wrap(async (req, res) => {
  const me = req.user.id;
  const plan = await loadPlan(toId(req.params.id, "plan id"));

  const isAdmin = ["ADMIN", "SUPER_ADMIN"].includes(req.user.role);
  if (!isAdmin && !(await canViewPlan(me, plan))) {
    throw new HttpError(403, "You cannot view this plan");
  }

  // NEW (Package T): ?employee_id=<owner> from the CRM -> edit buttons for Admin / reporting chain
  let canAct = false;
  if (plan.user_id !== me && requestedEmployeeId(req) === plan.user_id) {
    canAct = await canActForEmployee(req, plan.user_id);
  }
  const payload = await buildPlanPayload(plan, me, { canAct });
  payload.logs = await model.getLogs(plan.id);
  payload.new_dealers_done = await hist.countNewDealers(
    plan.user_id,
    plan.week_start,
    plan.week_end,
  );
  return ok(res, payload);
});

// PUT /plans/:id/days/:date
// body: { beat_id, purpose, sales_target, collection_target, abs_target,
//         new_dealer_target, remark }
exports.saveDay = wrap(async (req, res) => {
  const me = req.user.id;
  const planId = toId(req.params.id, "plan id");
  const date = req.params.date;
  if (!D.isValidDate(date)) throw new HttpError(400, "date must be YYYY-MM-DD");

  const plan = await loadDayEditablePlan(req, planId);
  const actorOpts = plan._actor;

  if (date < plan.week_start || date > plan.week_end) {
    throw new HttpError(400, "This date is outside the plan week");
  }
  if (date < D.todayIST()) {
    throw new HttpError(400, "You cannot plan a past date");
  }

  const owner = await model.getUserForPlan(plan.user_id); // CHANGED (Package T): the plan's employee
  const holidays = await model.getHolidaySet(date, date);
  const reason = D.nonWorkingReason(date, owner && owner.week_off, holidays);
  if (reason) {
    throw new HttpError(
      400,
      reason === "HOLIDAY"
        ? "This date is a company holiday"
        : actorOpts.canAct ? "This date is the employee's weekly off" : "This date is your weekly off",
    );
  }

  // on an APPROVED plan only NEW days (or his own pending / rejected added days)
  // can be saved. Changing an approved day needs a Beat Change Request.
  const addOn = plan.status === "APPROVED";
  let existing = null;
  if (addOn) {
    existing = await model.getPlanDay(planId, date);
    if (existing && !OPEN_DAY_STATES.includes(existing.amend_status)) {
      throw new HttpError(
        409,
        "This day is already approved. To change it, raise a Beat Change Request.",
      );
    }
  }

  const beatId = toId(req.body.beat_id, "beat_id");
  const beat = await model.getBeatForUser(beatId, plan.user_id);
  if (!beat) throw new HttpError(400, actorOpts.canAct ? "This beat is not assigned to this employee" : "This beat is not assigned to you");

  // a day revised through an approved Beat Change Request
  const change = addOn ? await rpt.getActiveChangeForDay(planId, date) : null;
  if (change) {
    if (change.requested_beat_id && beatId !== change.requested_beat_id) {
      throw new HttpError(
        400,
        `Your manager approved "${change.requested_beat_name}". Select that beat.`,
      );
    }
    if (!change.requested_beat_id && beatId === change.original_beat_id) {
      throw new HttpError(400, "Select a different beat from the original one");
    }
  }

  await model.upsertDay(planId, date, {
    beatId,
    purpose: clean(req.body.purpose, 255),
    salesTarget: toAmount(req.body.sales_target, "Sales target"),
    collectionTarget: toAmount(req.body.collection_target, "Collection target"),
    absTarget: toAmount(req.body.abs_target, "ABS target"),
    newDealerTarget: toCount(req.body.new_dealer_target, "New dealer target"),
    remark: clean(req.body.remark, 500),
  }, addOn ? "PENDING" : null);

  if (addOn && change) {
    // a repeat tap with the same beat adds no second history row
    const isNewSubmission =
      existing.amend_status !== "PENDING" || existing.beat_id !== beatId;

    if (isNewSubmission) {
      await rpt.recordResubmission(change.id, planId, date, me);
      await model.addLog(planId, "DAY_RESUBMITTED", me, date);
    }

    if (plan.approver_id) {
      notify([plan.approver_id], {
        planId,
        type: "BEAT_DAYS_ADDED",
        title: "Revised beat awaiting approval",
        message: `${owner.name} resubmitted ${fmtDate(date)} in the beat plan for ${weekLabel(plan)}`,
        skipIfUnread: true,
      });
    }
  } else if (addOn) {
    await model.addLog(planId, "DAY_ADDED", me, date);

    if (plan.approver_id) {
      notify([plan.approver_id], {
        planId,
        type: "BEAT_DAYS_ADDED",
        title: "New beat days awaiting approval",
        message: `${owner.name} added new day(s) to the approved beat plan for ${weekLabel(plan)}`,
        skipIfUnread: true,
      });
    }
  }

  // editing a rejected plan turns it back into a draft
  if (plan.status === "REJECTED") {
    await model.transitionStatus(planId, ["REJECTED"], { status: "DRAFT" });
  }

  const fresh = await loadPlan(planId);
  return ok(
    res,
    await buildPlanPayload(fresh, me, actorOpts),
    change
      ? "Revised beat sent to your manager for approval"
      : addOn
        ? "Day added – waiting for your manager's approval"
        : "Day plan saved",
  );
});

// DELETE /plans/:id/days/:date   -> clear one planned day
exports.clearDay = wrap(async (req, res) => {
  const me = req.user.id;
  const planId = toId(req.params.id, "plan id");
  const date = req.params.date;
  if (!D.isValidDate(date)) throw new HttpError(400, "date must be YYYY-MM-DD");

  const plan = await loadDayEditablePlan(req, planId);
  if (date < D.todayIST()) {
    throw new HttpError(400, "You cannot change a past date");
  }

  if (plan.status === "APPROVED") {
    // only an added day that is still pending / rejected can be removed
    const existing = await model.getPlanDay(planId, date);
    if (existing && !["PENDING", "REJECTED"].includes(existing.amend_status)) {
      throw new HttpError(
        409,
        "This day is already approved. To change it, raise a Beat Change Request.",
      );
    }
    // a day under an approved change must be resubmitted, not removed
    if (await rpt.getActiveChangeForDay(planId, date)) {
      throw new HttpError(409, "This day has an approved beat change. Resubmit it instead.");
    }
  }

  await model.deleteDay(planId, date);
  if (plan.status === "REJECTED") {
    await model.transitionStatus(planId, ["REJECTED"], { status: "DRAFT" });
  }

  const fresh = await loadPlan(planId);
  return ok(res, await buildPlanPayload(fresh, me, plan._actor), "Day plan cleared");
});

// POST /plans/:id/submit   -> send to the reporting manager
exports.submitPlan = wrap(async (req, res) => {
  const me = req.user.id;
  const planId = toId(req.params.id, "plan id");
  const plan = await loadEditablePlan(req, planId);
  const actorOpts = plan._actor;

  const planned = await model.countPlannedDays(planId);
  if (planned < MIN_DAYS_TO_SUBMIT) {
    throw new HttpError(
      400,
      `Plan at least ${MIN_DAYS_TO_SUBMIT} day before submitting`,
    );
  }

  // CHANGED (Package T): the plan's employee (= me for the APK); approval rules unchanged
  const employee = await model.getUserForPlan(plan.user_id);
  const approverId = await resolveApproverId(employee);

  // top of the hierarchy (nobody to report to) -> auto approved
  if (!approverId) {
    const done = await model.transitionStatus(planId, EDITABLE, {
      status: "APPROVED",
      approver_id: null,
      submitted_at: model.NOW,
      decided_by: me,
      decided_at: model.NOW,
      manager_remark: null,
    });
    if (!done) throw new HttpError(409, "Plan status has just changed, please refresh");

    await model.addLog(planId, "AUTO_APPROVED", me, "No reporting manager");
    const fresh = await loadPlan(planId);
    return ok(res, await buildPlanPayload(fresh, me, actorOpts), "Plan approved automatically");
  }

  const done = await model.transitionStatus(planId, EDITABLE, {
    status: "SUBMITTED",
    approver_id: approverId,
    submitted_at: model.NOW,
    decided_by: null,
    decided_at: null,
    manager_remark: null,
  });
  if (!done) throw new HttpError(409, "Plan status has just changed, please refresh");

  await model.addLog(planId, "SUBMITTED", me, actorOpts.canAct ? `Submitted from the CRM for ${employee.name}` : undefined);

  notify([approverId], {
    planId,
    type: "BEAT_PLAN_SUBMITTED",
    title: "Beat plan awaiting approval",
    message: `${employee.name} submitted the beat plan for ${weekLabel(plan)}`,
  });

  const fresh = await loadPlan(planId);
  return ok(res, await buildPlanPayload(fresh, me, actorOpts), "Plan submitted for approval");
 
});

// POST /plans/:id/withdraw   -> take back a submitted plan (before manager acts)
exports.withdrawPlan = wrap(async (req, res) => {
  const me = req.user.id;
  const planId = toId(req.params.id, "plan id");
  const plan = await loadPlan(planId);
  const actorOpts = await assertPlanActor(req, plan); // CHANGED (Package T): owner or Admin / reporting chain

  const done = await model.transitionStatus(planId, ["SUBMITTED"], {
    status: "DRAFT",
    approver_id: null,
    submitted_at: null,
  });
  if (!done) {
    throw new HttpError(409, "Only a submitted plan can be withdrawn");
  }

  await model.addLog(planId, "WITHDRAWN", me);

  clearPending(planId);
  const fresh = await loadPlan(planId);
  return ok(res, await buildPlanPayload(fresh, me, actorOpts), "Plan withdrawn");
});

// ------------------------------------------------------------------
//  APPROVAL  (manager side)
// ------------------------------------------------------------------

// GET /approvals/pending
exports.pendingApprovals = wrap(async (req, res) => {
  const rows = await model.listPendingForApprover(req.user.id);
  const data = rows.map((p) => ({
    id: p.id,
    user_id: p.user_id,
    user_name: p.user_name,
    job_role: p.job_role,
    week_start: p.week_start,
    week_end: p.week_end,
    submitted_at: p.submitted_at,
    days_planned: Number(p.days_planned) || 0,
    total_sales: Number(p.total_sales) || 0,
    total_collection: Number(p.total_collection) || 0,
    total_new_dealers: Number(p.total_new_dealers) || 0,
    is_amendment: p.status === "APPROVED", // approved plan with NEW days waiting
    pending_days: Number(p.pending_days) || 0,
  }));
  return ok(res, data);
});

const decide = async (req, res, decision) => {
  const me = req.user.id;
  const planId = toId(req.params.id, "plan id");
  const plan = await loadPlan(planId);

  if (plan.user_id === me) {
    throw new HttpError(403, "You cannot approve your own plan");
  }

  // the assigned manager, or anybody above him in the reporting chain
  let allowed = plan.approver_id === me;
  if (!allowed) {
    const team = await model.getSubordinateIds(me);
    allowed = team.includes(plan.user_id);
  }
  if (!allowed) throw new HttpError(403, "You are not allowed to decide this plan");

  const remark = clean(req.body.remark, 500);
  if (decision === "REJECTED" && remark.length < 3) {
    throw new HttpError(400, "Please give a reason for rejecting");
  }

  const decider = await model.getUserForPlan(me);
  const deciderName = (decider && decider.name) || "Your manager";
  const approved = decision === "APPROVED";

  // new days added to an already approved plan
  if (plan.status === "APPROVED") {
    // read before deciding: decideAmendments clears the PENDING state
    const revisedDays = await rpt.getPendingRevisedDays(planId);

    const changed = await model.decideAmendments(planId, decision, remark);
    if (!changed) {
      throw new HttpError(409, "There are no new days waiting for approval");
    }
    await rpt.recordRevisionDecision(revisedDays, decision, me, remark);
    await model.addLog(planId, `DAYS_${decision}`, me, remark || null);

    clearPending(planId);
    notify([plan.user_id], {
      planId,
      type: approved ? "BEAT_DAYS_APPROVED" : "BEAT_DAYS_REJECTED",
      title: approved ? "New beat days approved" : "New beat days rejected",
      message: approved
        ? `${deciderName} approved the new day(s) in your beat plan for ${weekLabel(plan)}`
        : `${deciderName} rejected the new day(s) in your beat plan for ${weekLabel(plan)}: ${remark}`,
    });

    const freshPlan = await loadPlan(planId);
    return ok(
      res,
      await buildPlanPayload(freshPlan, me),
      approved ? "New days approved" : "New days rejected",
    );
  }

  const done = await model.transitionStatus(planId, ["SUBMITTED"], {
    status: decision,
    decided_by: me,
    decided_at: model.NOW,
    manager_remark: remark || null,
  });
  if (!done) {
    throw new HttpError(409, "This plan is no longer waiting for approval");
  }

  await model.addLog(planId, decision, me, remark || null);

  clearPending(planId);
  notify([plan.user_id], {
    planId,
    type: approved ? "BEAT_PLAN_APPROVED" : "BEAT_PLAN_REJECTED",
    title: approved ? "Beat plan approved" : "Beat plan rejected",
    message: approved
      ? `${deciderName} approved your beat plan for ${weekLabel(plan)}${remark ? `: ${remark}` : ""}`
      : `${deciderName} rejected your beat plan for ${weekLabel(plan)}: ${remark}`,
  });

  const fresh = await loadPlan(planId);
  return ok(
    res,
    await buildPlanPayload(fresh, me),
    approved ? "Plan approved" : "Plan rejected",
  );
};

// POST /plans/:id/approve   body: { remark? }
exports.approvePlan = wrap((req, res) => decide(req, res, "APPROVED"));

// POST /plans/:id/reject    body: { remark }   (reason is required)
exports.rejectPlan = wrap((req, res) => decide(req, res, "REJECTED"));

// ------------------------------------------------------------------
//  TODAY'S BEAT  (Beat Plan home screen)
// ------------------------------------------------------------------

// GET /today
//  -> today's beat of the logged-in employee + the planned / completed counts
exports.getToday = wrap(async (req, res) => {
  const me = req.user.id;
  const today = D.todayIST();

  const row = await model.getTodayPlanDay(me, today);

  // APPROVED | PENDING | REJECTED | DRAFT | NONE
  let approvalState = "NONE";
  if (row) {
    if (row.plan_status === "APPROVED") {
      if (!row.amend_status || row.amend_status === "APPROVED") {
        approvalState = "APPROVED";
      } else {
        approvalState = row.amend_status; // PENDING or REJECTED (added day)
      }
    } else if (row.plan_status === "SUBMITTED") {
      approvalState = "PENDING";
    } else if (row.plan_status === "REJECTED") {
      approvalState = "REJECTED";
    } else {
      approvalState = "DRAFT";
    }
  }

  // visits are compared with the beat's parties only when the beat is approved
  let partyIds = [];
  if (row && approvalState === "APPROVED") {
    partyIds = await model.getBeatPartyIds(row.beat_id);
  }

  // completed = customers of today's beat that the employee visited,
  // unplanned  = other customers he visited today
  let completed = 0;
  let unplanned = 0;
  try {
    const split = await rpt.getTodayVisitSplit(
      me,
      today,
      approvalState === "APPROVED" && row ? row.beat_id : 0,
    );
    completed = split.inBeat;
    unplanned = split.total - split.inBeat;
  } catch (err) {
    // never break the home screen if the visits table differs from what we expect
    console.error("BEAT TODAY visits count failed:", err.message);
  }

  return ok(res, {
    date: today,
    approval_state: approvalState,
    plan_id: row ? row.plan_id : null,
    beat: row
      ? {
          id: row.beat_id,
          name: row.beat_name,
          market_area: row.market_area || "",
          district: row.district || "",
          total_km: Number(row.total_km) || 0,
          parties_count: Number(row.parties_count) || 0,
          is_new_location: row.source === "ADHOC",
          purpose: row.purpose || "",
          sales_target: Number(row.sales_target) || 0,
          collection_target: Number(row.collection_target) || 0,
          new_dealer_target: Number(row.new_dealer_target) || 0,
          remark: row.remark || "",
        }
      : null,
    counts: {
      planned: partyIds.length,
      completed,
      missed: 0, // a party is "missed" only after the day is over
      unplanned,
    },
  });
});


// ------------------------------------------------------------------
//  NOTIFICATIONS  (bell / app inbox of the logged-in user)
// ------------------------------------------------------------------

// optional ?category=ABS|BP|ADR|BEAT (Advance Booking / Business Plan / Additional Discount / beat plan). Anything else
// (or none) = every notification, as before.
const notificationCategory = (q) => {
  const c = String((q && q.category) || "").trim().toUpperCase();
  return model.NOTIFICATION_CATEGORIES.includes(c) ? c : undefined;
};
// a failed sync must never break the bell
const syncLeaveAlerts = (userId) =>
  Leave.syncApproverNotifications(userId)
    .catch((e) => console.error("LEAVE NOTIFY SYNC ERROR:", e));

// GET /notifications?unread=1&page=1&limit=10&category=
exports.myNotifications = wrap(async (req, res) => {
    await syncLeaveAlerts(req.user.id);
  const page = Math.max(Number(req.query.page) || 1, 1);
  const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 50);
  const out = await model.listNotifications(req.user.id, {
    unreadOnly: req.query.unread === "1",
    page,
    limit,
    category: notificationCategory(req.query),
  });
  return ok(res, {
    items: out.rows,
    total: out.total,
    page,
    limit,
    unread_count: out.unread,
  });
});

// GET /notifications/unread-count[?category=]  -> { unread_count, by_category: { ABS, BP, ADR, BEAT } }
exports.unreadNotificationCount = wrap(async (req, res) => {
    await syncLeaveAlerts(req.user.id);
  const [count, byCategory] = await Promise.all([
    model.countUnreadNotifications(req.user.id, { category: notificationCategory(req.query) }),
    model.countUnreadByCategory(req.user.id),
  ]);
  return ok(res, {
    unread_count: count,
    by_category: byCategory,
  });
});

// PATCH /notifications/:nid/read
exports.markNotificationRead = wrap(async (req, res) => {
  await model.markNotificationRead(req.user.id, toId(req.params.nid, "notification id"));
  return ok(res, null, "Marked as read");
});

// PATCH /notifications/read-all
exports.markAllNotificationsRead = wrap(async (req, res) => {
  await model.markAllNotificationsRead(req.user.id, { category: notificationCategory(req.query) });
  return ok(res, null, "All marked as read");
});

// DELETE /notifications/:nid
exports.deleteNotification = wrap(async (req, res) => {
  const removed = await model.deleteNotification(
    req.user.id,
    toId(req.params.nid, "notification id"),
  );
  if (!removed) throw new HttpError(404, "Notification not found");
  return ok(res, null, "Notification deleted");
});

// DELETE /notifications
exports.deleteAllNotifications = wrap(async (req, res) => {
  const deleted = await model.deleteAllNotifications(req.user.id);
  return ok(res, { deleted }, "Notifications cleared");
});


// today's date in India (server may run in UTC)

const todayIST = () =>
  new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);

const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// Saturday -> Friday week that contains `iso`
const satFriWeek = (iso) => {
  const dow = new Date(`${iso}T00:00:00Z`).getUTCDay(); // 0=Sun ... 6=Sat
  const start = addDays(iso, -((dow + 1) % 7));
  return { start, end: addDays(start, 6) };
};

exports.getWeekSummary = async (req, res) => {
  try {
    const userId = req.user.id; // same way your other handlers read it
    const today = todayIST();

    const plan = await model.getWeekPlanRange(userId, today);
    const fallback = satFriWeek(today);
    const weekStart = plan ? plan.week_start : fallback.start;
    const weekEnd = plan ? plan.week_end : fallback.end;

    const days = plan
      ? await model.getWeekBeatDays(plan.id, userId)
      : [];

    let completed = 0, missed = 0, remaining = 0;
    for (const d of days) {
      if (Number(d.done) === 1) completed++;
      else if (d.plan_date < today) missed++;
      else remaining++;
    }

    // unplanned: days with visits (up to today) that have no approved beat day
    const plannedDates = new Set(days.map((d) => d.plan_date));
    const lastDay = today < weekEnd ? today : weekEnd;
    let unplanned = 0;
    if (weekStart <= lastDay) {
      const visitDates = await model.getVisitDates(userId, weekStart, lastDay);
      unplanned = visitDates.filter((d) => !plannedDates.has(d)).length;
    }

    return res.json({
      success: true,
      data: {
        week_start: weekStart,
        week_end: weekEnd,
        planned: days.length,
        completed,
        missed,
        remaining,
        unplanned,
      },
    });
  } catch (err) {
    console.error("getWeekSummary error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

exports.getRouteOverview = async (req, res) => {
  try {
    const userId = req.user.id;
    const today = todayYmd(); // your existing IST helper

    const withStatus = async (beatId, date) => {
      const [stops, visitedIds] = await Promise.all([
        model.getBeatStops(beatId),
        model.getVisitedCustomerIds(userId, date),
      ]);
      const v = new Set(visitedIds);
      return stops.map((s) => ({ ...s, visited: v.has(s.id) }));
    };

    // ---- today ----
    let todayRoute = null;
    const t = await model.getTodayPlanDay(userId, today);
    if (t && t.plan_status === "APPROVED" &&
        (t.amend_status === null || t.amend_status === "APPROVED")) {
      const stops = await withStatus(t.beat_id, today);
      todayRoute = {
        date: today,
        beat_name: t.beat_name,
        area: [t.market_area, t.district].filter(Boolean).join(", "),
        stops,
      };
    }

    // ---- week ----
    const week = [];
    const range = await model.getWeekPlanRange(userId, today);
    if (range) {
      const days = await model.getWeekBeatDays(range.id, userId);
      const names = await model.getPlanDays(range.id); // has beat_name per date
      const nameBy = new Map(names.map((d) => [d.plan_date, d.beat_name]));
      for (const d of days) {
        const stops = await withStatus(d.beat_id, d.plan_date);
        let status = "UPCOMING";
        if (d.plan_date === today) status = d.done ? "DONE" : "TODAY";
        else if (d.plan_date < today) status = d.done ? "DONE" : "MISSED";
        week.push({
          date: d.plan_date,
          beat_name: nameBy.get(d.plan_date) || "",
          status,
          stops,
        });
      }
    }

    res.json({ success: true, data: { today: todayRoute, week } });
  } catch (e) {
    console.error(e);
    res.status(500).json({ success: false, message: "Could not load route" });
  }
};
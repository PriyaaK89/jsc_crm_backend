const model = require("../models/beatPlan.model");
const rpt = require("../models/beatReport.model");
const hist = require("../models/beatHistory.model");
const D = require("../utils/beatDates");
const Leave = require("../models/leaveRequest.model");
const areaModel = require("../models/beatArea.model"); // NEW (Package C)
const beatAccess = require("../utils/beatAccess"); // NEW (Package C)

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
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ success: false, message: err.message });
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
  const tehsils = areas.map((a) => a.tehsil_name).filter(Boolean).join(", ");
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
const validateParties = async (partyIds, scope, excludeBeatId, assignedUserId = null, areas = null) => {
  if (!partyIds.length) return;

  if (areas && areas.length) {
    const tehsilIds = areas.map((a) => a.tehsil_id);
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
  }));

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
  start_point: (extra.startEnd && extra.startEnd.start_point) || "",
  end_point: (extra.startEnd && extra.startEnd.end_point) || "",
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
    { areas: areaMap.get(Number(beatId)) || [], startEnd: startEnd.get(Number(beatId)) },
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
  const access = await beatAccess.requireBeatAccess(me, "view", makeErr);

  const status = ["active", "inactive", "all"].includes(req.query.status)
    ? req.query.status
    : "active";
  const assignedUserId = req.query.assigned_user_id
    ? toId(req.query.assigned_user_id, "assigned_user_id")
    : null;

  const scope = await beatScope(me, access);
  const rows = await model.listManagedBeats({
    teamIds: scope.team,
    createdBy: me,
    status,
    assignedUserId,
    search: clean(req.query.search, 100),
    allBeats: scope.all,
  });
  const ids = rows.map((b) => b.id);
  const [areaMap, startEnd] = await Promise.all([areaModel.getAreasForBeats(ids), areaModel.getStartEnd(ids)]);
  return ok(
    res,
    rows.map((b) => mapBeat(b, null, { areas: areaMap.get(Number(b.id)) || [], startEnd: startEnd.get(Number(b.id)) })),
  );
});

// GET /beats/:id   -> one beat with its parties (Admin: any beat, with who added each party)
exports.getManagedBeat = wrap(async (req, res) => {
  const me = req.user.id;
  const access = await beatAccess.requireBeatAccess(me, "view", makeErr);
  const beatId = toId(req.params.id, "beat id");
  await loadManagedBeat(me, beatId, access);
  return ok(res, await beatPayload(beatId));
});

// POST /beats   body: { name, market_area, district, total_km, assigned_user_id,
//                       party_ids: [] (optional), areas: [{ district_id, tehsil_id }] (optional),
//                       start_point, end_point }
exports.createBeat = wrap(async (req, res) => {
  const me = req.user.id;
  const access = await beatAccess.requireBeatAccess(me, "create", makeErr);

  const areas = (await parseAreas(req.body.areas)) || [];
  const base = areaText(areas, parseBeatBody(req.body));
  const scope = await beatScope(me, access);

  const assignedUserId = req.body.assigned_user_id
    ? toId(req.body.assigned_user_id, "assigned_user_id")
    : me;
  if (!scope.team.includes(assignedUserId)) {
    throw new HttpError(403, "You can assign beats only to your own team");
  }

  const partyIds = parsePartyIds(req.body.party_ids) || [];
  // parties are optional; a beat needs at least its tehsils or one party
  if (!partyIds.length && !areas.length) {
    throw new HttpError(400, "Select the tehsils of the beat or at least one party");
  }
  await validateParties(partyIds, scope, null, assignedUserId, areas);

  const startEnd = parseStartEnd(req.body);
  const saveStartEnd = wantsStartEnd(req.body) && (await areaModel.hasStartEnd());

  const id = await model.createBeat({
    ...base,
    assignedUserId,
    source: "MASTER",
    createdBy: me,
    partyIds,
    inTx: async (conn, beatId) => {
      if (areas.length) await areaModel.replaceAreas(conn, beatId, areas, me);
      if (saveStartEnd) await areaModel.saveStartEnd(conn, beatId, startEnd);
    },
  });

  return ok(res, await beatPayload(id), "Beat created", 201);
});

// PUT /beats/:id   same body as create. Also used to REASSIGN (change assigned_user_id).
// areas missing = keep the beat's tehsils; areas [] = make it a classic beat again.
exports.updateBeat = wrap(async (req, res) => {
  const me = req.user.id;
  const access = await beatAccess.requireBeatAccess(me, "edit", makeErr);
  const beatId = toId(req.params.id, "beat id");
  const { beat, scope } = await loadManagedBeat(me, beatId, access);

  const newAreas = await parseAreas(req.body.areas);
  const areas = newAreas === null ? await areaModel.getAreas(beatId) : newAreas;
  const base = areaText(areas, parseBeatBody(req.body));

  const assignedUserId = req.body.assigned_user_id
    ? toId(req.body.assigned_user_id, "assigned_user_id")
    : beat.assigned_user_id;
  if (!scope.team.includes(assignedUserId)) {
    throw new HttpError(403, "You can assign beats only to your own team");
  }

  const partyIds = parsePartyIds(req.body.party_ids);
  if (partyIds) {
    if (!partyIds.length && !areas.length) {
      throw new HttpError(400, "Select the tehsils of the beat or at least one party");
    }
    await validateParties(partyIds, scope, beatId, assignedUserId, areas);
  } else {
    const existing = await model.getBeatParties(beatId);
    const ids = existing.map((p) => p.id);
    if (newAreas !== null && newAreas.length && ids.length) {
      // tehsils changed, parties kept: they must still lie in the new tehsils
      await validateParties(ids, scope, beatId, assignedUserId, areas);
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
      if (saveAreas) await areaModel.replaceAreas(conn, id, newAreas, me);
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

  return ok(res, await beatPayload(beatId), message);
});

// POST /beats/:id/status   body: { is_active: true | false }
exports.setBeatStatus = wrap(async (req, res) => {
  const me = req.user.id;
  const access = await beatAccess.requireBeatAccess(me, "edit", makeErr);
  const beatId = toId(req.params.id, "beat id");
  const { beat, scope } = await loadManagedBeat(me, beatId, access);

  if (typeof req.body.is_active !== "boolean") {
    throw new HttpError(400, "is_active must be true or false");
  }
  const makeActive = req.body.is_active;
  const today = D.todayIST();

  if (!makeActive) {
    await guardPendingUses(beatId, today);
    await model.setBeatActive(beatId, false);
    const cleared = await model.clearFutureDraftDays(beatId, today);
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
  await validateParties(
    parties.map((p) => p.id),
    scope,
    beatId,
    beat.assigned_user_id,
    await areaModel.getAreas(beatId),
  );
  await model.setBeatActive(beatId, true);
  return ok(res, await beatPayload(beatId), "Beat activated");
});

// GET /parties?assigned_user_id=&search=&exclude_beat_id=&limit=&offset=&tehsil_ids=1,2
//   classic: parties of the manager's team, each flagged if it is already in another beat
//   tehsil_ids given (area beat): parties lying in those tehsils, any owner
exports.searchParties = wrap(async (req, res) => {
  const me = req.user.id;
  const access = await beatAccess.getBeatAccess(me);
  if (!access.create && !access.edit) {
    await beatAccess.requireBeatAccess(me, "create", makeErr);
  }
  const scope = await beatScope(me, access);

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

// GET /beats/:id/area-parties?search=&type=&limit=&offset=
//   parties lying in the beat's tehsils; ones already in this or another active beat are flagged
exports.getAreaParties = wrap(async (req, res) => {
  const me = req.user.id;
  const beatId = toId(req.params.id, "beat id");
  const { beat, areas } = await loadAreaBeatFor(me, beatId);
  const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 50);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const { rows, total } = await areaModel.searchAreaParties({
    tehsilIds: areas.map((a) => a.tehsil_id),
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

  await validateParties(fresh, { all: true, team: [] }, beatId, beat.assigned_user_id, areas);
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
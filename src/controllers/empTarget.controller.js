const db = require("../config/db");
const empTargetModel = require("../models/empTarget.model");
const { getHierarchyIds } = require("./rollingUser.controller");
const visitTargetModel = require("../models/visitTargetTemplate.model");
const { getUserWithRole } = require("../models/rollingUser.model");
const { getSubordinates } = require("./rollingUser.controller");
// NEW (Dec 2026): APK target period filter (Monthly / Quarterly / Half-Yearly / Yearly / assigned)
const TP = require("../utils/targetPeriodFilter");
// NEW (Target Management, Dec 2026): month edits of multi-month targets + carry forward
const monthsModel = require("../models/empTargetMonths.model");
const CF = require("../utils/targetCarryForward");
const TARGET_TYPES = ["SALE", "COLLECTION", "NEW_DISTRIBUTOR"];
const DURATION_MONTHS = { MONTHLY: 1, QUARTERLY: 3, HALF_YEARLY: 6, YEARLY: 12 };
const ADMIN_ROLES = ["SUPER_ADMIN", "ADMIN"];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// start_date "YYYY-MM-DD" -> last day of the period (e.g. 2026-10-01 MONTHLY -> 2026-10-31)
function calculateEndDate(start_date, duration_type) {
  const months = DURATION_MONTHS[duration_type];
  const [y, m, d] = String(start_date).slice(0, 10).split("-").map(Number);

  const end = new Date(Date.UTC(y, m - 1 + months, d - 1));
  return end.toISOString().split("T")[0];
}

// Returns an error message or null
function validateTargetBody(body) {
  const { user_id, role, target_type, duration_type, start_date, categories, target_amount } = body;

  if (!user_id || !role || !target_type || !duration_type || !start_date || !target_amount) {
    return "All fields are required";
  }
  if (!TARGET_TYPES.includes(target_type)) {
    return "Invalid target_type";
  }
  if (!DURATION_MONTHS[duration_type]) {
    return "Invalid duration_type";
  }
  if (!/^\d{4}-\d{2}-\d{2}/.test(String(start_date))) {
    return "start_date must be in YYYY-MM-DD format";
  }
  if (Number(target_amount) <= 0) {
    return "target_amount must be greater than 0";
  }
  if (target_type === "SALE" && (!Array.isArray(categories) || categories.length === 0)) {
    return "At least one category is required for a sale target";
  }
  return null;
}

// Categories only apply to SALE targets
const categoriesFor = (target_type, categories) =>
  target_type === "SALE" ? categories : [];


// Collection targets: the admin picks from the employee's ASSIGNED areas.
// Returns { rows } (area paths to store) or { error }.
async function resolveCollectionAreas(connection, body) {
  const { user_id, target_type, collection_area_ids } = body;

  if (target_type !== "COLLECTION") return { rows: [] };

  const assigned = await empTargetModel.countActiveAreas(connection, user_id);

  // employee has no areas assigned: nothing to choose, the target counts all their collection
  if (assigned === 0) return { rows: [] };

  const ids = Array.isArray(collection_area_ids)
    ? [...new Set(collection_area_ids.map(Number))]
    : [];

  if (ids.length === 0) {
    return { error: "Select at least one collection area for this employee" };
  }
  if (ids.some((id) => !Number.isInteger(id) || id <= 0)) {
    return { error: "Invalid collection area" };
  }

  const rows = await empTargetModel.getActiveAreasByIds(connection, user_id, ids);

  if (rows.length !== ids.length) {
    return { error: "One or more selected areas are not assigned to this employee" };
  }

  return { rows };
}
// ================= CREATE =================
exports.createEmployeeTarget = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const error = validateTargetBody(req.body);
    if (error) {
      return res.status(400).json({ message: error });
    }

    const { user_id, role, target_type, duration_type, start_date, categories, target_amount } = req.body;

    // validate the chosen areas before anything is written
    const { rows: areaRows, error: areaError } = await resolveCollectionAreas(connection, req.body);
    if (areaError) {
      return res.status(400).json({ message: areaError });
    }

    const created_by = req.user.id;
    const end_date = calculateEndDate(start_date, duration_type);

    await connection.beginTransaction();

    const employeeTargetId = await empTargetModel.createEmployeeTarget(connection, {
      user_id,
      role,
      target_type,
      duration_type,
      start_date: String(start_date).slice(0, 10),
      end_date,
      target_amount,
      created_by
    });

    await empTargetModel.insertTargetCategories(
      connection,
      employeeTargetId,
      categoriesFor(target_type, categories)
    );

    await empTargetModel.insertTargetAreas(connection, employeeTargetId, areaRows);

    await connection.commit();

    res.status(201).json({
      message: "Employee target created successfully",
      id: employeeTargetId
    });
  } catch (error) {
    await connection.rollback();
    res.status(500).json({ message: error.message });
  } finally {
    connection.release();
  }
};

// ================= GET ALL =================
exports.getEmployeeTargets = async (req, res) => {
  try {
    const { page = 1, limit = 10, search = "", role = "",
      target_type = "", duration_type = "" } = req.query;

    const targets = await empTargetModel.getEmployeeTargets({
      page, limit, search, role, target_type, duration_type
    });

    res.status(200).json({
      message: "Targets fetched successfully",
      ...targets
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ================= GET SINGLE =================
exports.getEmployeeTargetById = async (req, res) => {
  try {
    const target = await empTargetModel.getEmployeeTargetById(req.params.id);

    if (!target) {
      return res.status(404).json({ message: "Target not found" });
    }

    res.status(200).json({
      message: "Target fetched successfully",
      data: target
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ================= UPDATE =================
exports.updateEmployeeTarget = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const error = validateTargetBody(req.body);
    if (error) {
      return res.status(400).json({ message: error });
    }

    const { id } = req.params;
    const { user_id, role, target_type, duration_type, start_date, categories, target_amount } = req.body;

    const { rows: areaRows, error: areaError } = await resolveCollectionAreas(connection, req.body);
    if (areaError) {
      return res.status(400).json({ message: areaError });
    }

    const end_date = calculateEndDate(start_date, duration_type);

    // NEW (Target Management): the months of the old period no longer apply when the start
    // date or duration changes, so edited months go back to the equal split. A new amount
    // alone keeps the edited months (unedited months follow the new amount).
    const before = await empTargetModel.getTargetCore(connection, id);

    await connection.beginTransaction();

    if (before && (before.start_date !== String(start_date).slice(0, 10) || before.duration_type !== duration_type)) {
      await monthsModel.clearOverrides(connection, id);
    }

    const affected = await empTargetModel.updateEmployeeTarget(connection, id, {
      user_id, role, target_type,
      duration_type, start_date: String(start_date).slice(0, 10),
      end_date, target_amount
    });

    if (!affected) {
      await connection.rollback();
      return res.status(404).json({ message: "Target not found" });
    }

    await empTargetModel.deleteTargetCategories(connection, id);
    await empTargetModel.insertTargetCategories(
      connection,
      id,
      categoriesFor(target_type, categories)
    );

    // replace the stored areas (also clears them if the type is no longer COLLECTION)
    await empTargetModel.deleteTargetAreas(connection, id);
    await empTargetModel.insertTargetAreas(connection, id, areaRows);

    await connection.commit();

    res.status(200).json({ message: "Employee target updated successfully" });
  } catch (error) {
    await connection.rollback();
    res.status(500).json({ message: error.message });
  } finally {
    connection.release();
  }
};

// ================= DELETE =================
exports.deleteEmployeeTarget = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const { id } = req.params;

    await connection.beginTransaction();

     await empTargetModel.deleteTargetCategories(connection, id);
    await empTargetModel.deleteTargetAreas(connection, id);
    await monthsModel.clearOverrides(connection, id); // NEW (Target Management)
    await empTargetModel.deleteEmployeeTarget(connection, id);

    await connection.commit();

    res.status(200).json({ message: "Employee target deleted successfully" });
  } catch (error) {
    await connection.rollback();
    res.status(500).json({ message: error.message });
  } finally {
    connection.release();
  }
};

// ================= HELPERS (my targets / team targets) =================
const validateRange = (start_date, end_date) => {
  if (!start_date && !end_date) return null;
  if (!start_date || !end_date) return "Both start_date and end_date are required";
  if (!DATE_RE.test(start_date) || !DATE_RE.test(end_date)) {
    return "Dates must be in YYYY-MM-DD format";
  }
  if (start_date > end_date) return "start_date cannot be after end_date";
  return null;
};

const toTargetItem = (t) => ({
  id: t.id,
  target_type: t.target_type,
  duration_type: t.duration_type,
  start_date: t.start_date,
  end_date: t.end_date,
  target_amount: Number(t.target_amount),
  achieved_amount: t.achieved_amount,
  pending_amount: t.pending_amount,
  achievement_percent: t.achievement_percent, // not capped; clamp to 100 for the chart if needed
   collection_scope: t.collection_scope,   // "ALL" | "AREAS" (collection targets only)
   collection_area_count: t.collection_area_count,
  unmapped_amount: t.unmapped_amount,
  // NEW (Dec 2026): SALE targets — sales and sales returns (credit notes); achieved = net
  ...(t.sale_gross_amount !== undefined ? { sale_gross_amount: t.sale_gross_amount, sale_return_amount: t.sale_return_amount } : {}),
  category_ids: t.category_ids ? String(t.category_ids).split(",").map(Number) : [],
  // NEW (Target Management, Dec 2026): only present when plans were attached (additive)
  ...(t.status !== undefined ? {
    carried_forward: t.carried_forward,
    effective_target: t.effective_target,
    effective_pending: t.effective_pending,
    period_state: t.period_state,
    status: t.status,
    plan: t.plan || null,
    current_month: t.current_month || null
  } : {})
});

// One row per target_type + duration_type (e.g. SALE MONTHLY) -> used by the donut cards
const buildSummary = (targets) => {
  const map = new Map();

  targets.forEach((t) => {
    const key = `${t.target_type}|${t.duration_type}`;

    if (!map.has(key)) {
      map.set(key, {
        target_type: t.target_type,
        duration_type: t.duration_type,
        target_amount: 0,
        achieved_amount: 0
      });
    }

    const s = map.get(key);
    s.target_amount += t.target_amount;
    s.achieved_amount += t.achieved_amount;
  });

  return Array.from(map.values()).map((s) => ({
    ...s,
    pending_amount: Math.max(s.target_amount - s.achieved_amount, 0),
    achievement_percent:
      s.target_amount > 0
        ? Number(((s.achieved_amount / s.target_amount) * 100).toFixed(2))
        : 0
  }));
};

// ================= MY TARGETS (employee APK) =================
// GET /my-targets?duration_type=MONTHLY&target_type=SALE&start_date=&end_date=
exports.getMyTargets = async (req, res) => {
  try {
    const { target_type, duration_type, start_date, end_date } = req.query;

    const rangeError = validateRange(start_date, end_date);
    if (rangeError) {
      return res.status(400).json({ success: false, message: rangeError });
    }

    // NEW (Dec 2026): duration_type=ASSIGNED -> the targets running today in their assigned
    // period (shortest one per type). Without duration_type the old behaviour is unchanged.
    const assigned = String(duration_type || "").toUpperCase() === "ASSIGNED";
    const period = TP.parsePeriod(duration_type);

    let rows = await empTargetModel.getTargetsByFilters({
      userId: req.user.id,
      targetType: target_type || undefined,
      durationType: assigned ? undefined : (duration_type || undefined),
      startDate: start_date || undefined,
      endDate: end_date || undefined
    });
    if (assigned) rows = TP.pickAssigned(rows);
    // NEW (Target Management): carry forward + this month of yearly targets (additive fields)
    rows = await empTargetModel.attachPlans(rows);

    const targets = rows.map(toTargetItem);

    const body = {
      success: true,
      data: targets,
      summary: buildSummary(targets)
    };
    // NEW (Dec 2026): period shown + the visit target for the same filter (additive fields)
    if (duration_type && !period.error && !start_date && !end_date) {
      body.period = TP.describe(period, rows);
      // NEW (Package Z): periods that have a target running today (APK marks the filter chips)
      body.period.assigned_durations = await TP.assignedDurations([req.user.id]);
      body.visit = await TP.visitSummary([req.user.id], period);
    }
    return res.status(200).json(body);
  } catch (error) {
    console.error("getMyTargets error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch targets" });
  }
};

// ================= TEAM TARGETS (admin panel + manager APK) =================
// GET /team-targets?level=2&user_id=&target_type=&duration_type=&start_date=&end_date=
exports.getTeamTargets = async (req, res) => {
  try {
    const { level, user_id, target_type, duration_type, start_date, end_date } = req.query;

    const rangeError = validateRange(start_date, end_date);
    if (rangeError) {
      return res.status(400).json({ success: false, message: rangeError });
    }

    // admins see everyone; others see themselves + their subordinates
    // const userIds = ADMIN_ROLES.includes(req.user.role) ? null : await getHierarchyIds(req.user.id);

          const userIds = await getHierarchyIds(req.user.id);

    let rows = await empTargetModel.getTargetsByFilters({
      userIds,
      userId: user_id ? Number(user_id) : undefined,
      level: level ? Number(level) : undefined,
      targetType: target_type || undefined,
      durationType: duration_type || undefined,
      startDate: start_date || undefined,
      endDate: end_date || undefined
    });
    // NEW (Target Management): ?with_plan=1 adds carry forward / month plan fields
    if (String(req.query.with_plan) === "1") rows = await empTargetModel.attachPlans(rows);

    const userMap = new Map();

    rows.forEach((r) => {
      if (!userMap.has(r.user_id)) {
        userMap.set(r.user_id, {
          id: r.user_id,
          name: r.user_name,
          contact_no: r.contact_no,
          role_name: r.role_name,
          level: r.level,
          targets: []
        });
      }
      userMap.get(r.user_id).targets.push(toTargetItem(r));
    });

    const data = Array.from(userMap.values()).map((u) => ({
      ...u,
      summary: buildSummary(u.targets)
    }));

    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error("getTeamTargets error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch team targets" });
  }
};

// ================= ALL TARGETS (admin: every employee, no hierarchy) =================
// GET /all-targets?level=&user_id=&target_type=&duration_type=&search=&start_date=&end_date=&period=all
exports.getAllTargets = async (req, res) => {
  try {
    const {
      level, user_id, target_type, duration_type,
      search, start_date, end_date, period
    } = req.query;

    const rangeError = validateRange(start_date, end_date);
    if (rangeError) {
      return res.status(400).json({ success: false, message: rangeError });
    }

    let rows = await empTargetModel.getTargetsByFilters({
      userIds: null, // admin: no restriction
      userId: user_id ? Number(user_id) : undefined,
      level: level ? Number(level) : undefined,
      targetType: target_type || undefined,
      durationType: duration_type || undefined,
      search: search || undefined,
      startDate: start_date || undefined,
      endDate: end_date || undefined,
      allPeriods: period === "all"
    });
    // NEW (Target Management): ?with_plan=1 adds carry forward / month plan fields
    if (String(req.query.with_plan) === "1") rows = await empTargetModel.attachPlans(rows);

    // flat list: one row per target, with employee info (table friendly)
    const data = rows.map((r) => ({
      ...toTargetItem(r),
      user_id: r.user_id,
      user_name: r.user_name,
      contact_no: r.contact_no,
      role_name: r.role_name,
      level: r.level
    }));

    // company-wide totals per target type + duration (for dashboard cards)
    return res.status(200).json({
      success: true,
      data,
      summary: buildSummary(data)
    });
  } catch (error) {
    console.error("getAllTargets error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch targets" });
  }
};

// ================= MY GROUP TARGETS (me + everyone below me, all levels) =================
// GET /my-group-employee-targets?duration_type=MONTHLY&start_date=&end_date=
exports.getMyGroupTargets = async (req, res) => {
  try {
    const { duration_type, start_date, end_date } = req.query;

    const rangeError = validateRange(start_date, end_date);
    if (rangeError) {
      return res.status(400).json({ success: false, message: rangeError });
    }

    // getHierarchyIds returns [me, ...all subordinates at every level]
    const ids = await getHierarchyIds(req.user.id);
    const memberCount = ids.length - 1;

    // Lowest level (nobody reports to this user): no group to show
    if (memberCount <= 0) {
      return res.status(200).json({
        success: true,
        has_group: false,
        member_count: 0,
        data: [],
        summary: [],
        visit: null
      });
    }

    // ---- SALE / COLLECTION / NEW_DISTRIBUTOR ----
    const rows = await empTargetModel.getTargetsByFilters({
      userIds: ids,
      durationType: duration_type || undefined,
      startDate: start_date || undefined,
      endDate: end_date || undefined
    });

    const targets = rows.map(toTargetItem);
    const summary = buildSummary(targets); // summed per target_type + duration_type

    // ---- VISIT (separate system: visit_target_assignments) ----
    const visitRows = await visitTargetModel.getTeamProgress({
      employeeIds: ids,
      periodStart: start_date || undefined,
      periodEnd: end_date || undefined
    });

    let visitTarget = 0;
    let visitAchieved = 0;

    visitRows.forEach((r) => {
      r.breakdown.forEach((b) => {
        visitTarget += Number(b.target_value) || 0;
        visitAchieved += Number(b.achieved) || 0;
      });
    });

    return res.status(200).json({
      success: true,
      has_group: true,
      member_count: memberCount,
      data: targets,
      summary,
      visit: {
        total_target: visitTarget,
        total_achieved: visitAchieved,
        achievement_percent:
          visitTarget > 0
            ? Number(((visitAchieved / visitTarget) * 100).toFixed(2))
            : 0
      }
    });
  } catch (error) {
    console.error("getMyGroupTargets error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch group targets" });
  }

};
// ================= GROUP SUMMARY (dashboard rings + filters + per-member breakdown) =================
// GET /my-group-summary?duration_type=MONTHLY&levels=2,3&user_ids=10,11&start_date=&end_date=
// ================= GROUP SUMMARY (dashboard rings + filters + per-member breakdown) =================
// GET /my-group-summary?duration_type=MONTHLY&levels=2,3&user_ids=10,11&start_date=&end_date=
exports.getMyGroupSummary = async (req, res) => {
  try {
    const { duration_type, start_date, end_date } = req.query;

    const rangeError = validateRange(start_date, end_date);
    if (rangeError) {
      return res.status(400).json({ success: false, message: rangeError });
    }

    const parseIds = (v) =>
      String(v || "")
        .split(",")
        .map((x) => Number(x.trim()))
        .filter((x) => Number.isInteger(x) && x > 0);

    const levels = parseIds(req.query.levels);
    const userIds = parseIds(req.query.user_ids);

    const me = await getUserWithRole(req.user.id);
    if (!me) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const subs = await getSubordinates(me.id);

    // Nobody reports to this user (FA / lowest level): no group section
    if (!subs.length) {
      return res.status(200).json({ success: true, can_view_team: false });
    }

    // me + everyone below, de-duplicated
    const everyone = [];
    const seen = new Set();
    for (const u of [me, ...subs]) {
      if (seen.has(u.id)) continue;
      seen.add(u.id);
      everyone.push({
        id: u.id,
        name: u.name,
        role_name: u.job_role,
        level: u.level,
        is_self: u.id === me.id
      });
    }

    // filter options (always the full, unfiltered list)
    const levelMap = new Map();
    everyone.forEach((u) => {
      const k = String(u.level);
      if (!levelMap.has(k)) {
        levelMap.set(k, { level: u.level, role_name: u.role_name, count: 0 });
      }
      levelMap.get(k).count += 1;
    });

    // filters are applied only inside the caller's own hierarchy,
    // so ids outside the team are simply ignored
    let selected = everyone;
    if (levels.length) selected = selected.filter((u) => levels.includes(Number(u.level)));
    if (userIds.length) selected = selected.filter((u) => userIds.includes(u.id));

    // NEW (Dec 2026): duration_type=ASSIGNED -> each member's target running today in its
    // assigned period (shortest per type). Absent duration_type stays MONTHLY as before.
    const assigned = String(duration_type || "").toUpperCase() === "ASSIGNED";
    let rows = selected.length
      ? await empTargetModel.getTargetsByFilters({
          userIds: selected.map((u) => u.id),
          durationType: assigned ? undefined : (duration_type || "MONTHLY"),
          startDate: start_date || undefined,
          endDate: end_date || undefined
        })
      : [];
    if (assigned) rows = TP.pickAssigned(rows);

    // ---- aggregate ----
    const summary = {};
    TARGET_TYPES.forEach((t) => {
      summary[t] = { target_amount: 0, achieved_amount: 0, member_count: 0, percent: 0 };
    });

    const memberMap = new Map();
    selected.forEach((u) => {
      const targets = {};
      TARGET_TYPES.forEach((t) => {
        targets[t] = { target_amount: 0, achieved_amount: 0 };
      });
      memberMap.set(u.id, { ...u, targets });
    });

    rows.forEach((r) => {
      const m = memberMap.get(r.user_id);
      if (!m || !summary[r.target_type]) return;

      const tgt = Number(r.target_amount) || 0;
      const ach = Number(r.achieved_amount) || 0;

      m.targets[r.target_type].target_amount += tgt;
      m.targets[r.target_type].achieved_amount += ach;
      summary[r.target_type].target_amount += tgt;
      summary[r.target_type].achieved_amount += ach;
    });

    const members = Array.from(memberMap.values());

    TARGET_TYPES.forEach((t) => {
      const s = summary[t];
      s.member_count = members.filter((m) => m.targets[t].target_amount > 0).length;
      s.percent =
        s.target_amount > 0
          ? Number(((s.achieved_amount / s.target_amount) * 100).toFixed(2))
          : 0;
    });

    // NEW (Dec 2026): period shown + group visit target for the same filter (additive fields)
    const period = TP.parsePeriod(duration_type || "MONTHLY");
    const periodInfo = !period.error && !start_date && !end_date ? TP.describe(period, rows) : null;
    const visit = !period.error && !start_date && !end_date && selected.length
      ? await TP.visitSummary(selected.map((u) => u.id), period)
      : null;

    return res.status(200).json({
      success: true,
      can_view_team: true,
      duration_type: duration_type || "MONTHLY",
      period: periodInfo,
      visit,
      summary,
      members,
      filters: {
        levels: Array.from(levelMap.values()),
        members: everyone
      }
    });
  } catch (error) {
    console.error("getMyGroupSummary error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch group summary" });
  }
};
// =====================================================================================
// NEW (Target Management, Dec 2026)
// =====================================================================================

// ================= COMBINED ASSIGN: Sale + Collection + New Distributor in one save =================
// POST /assign-employee-targets-combined
// { user_id, role, duration_type, start_date,
//   targets: [ { target_type: "SALE", target_amount, categories: [..] },
//              { target_type: "COLLECTION", target_amount, collection_area_ids: [..] },
//              { target_type: "NEW_DISTRIBUTOR", target_amount } ] }   (1 to 3 entries)
// Each entry becomes a normal employee_targets row (exactly like /assign-employee-target),
// all in one transaction: either every target is saved or none.
exports.createCombinedTargets = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const { user_id, role, duration_type, start_date } = req.body;
    const list = Array.isArray(req.body.targets) ? req.body.targets : [];

    if (!list.length) {
      return res.status(400).json({ message: "Fill in at least one target (Sale, Collection or New Distributor)" });
    }
    const types = list.map((t) => t && t.target_type);
    if (new Set(types).size !== types.length) {
      return res.status(400).json({ message: "Each target type can be given only once" });
    }

    const day = String(start_date || "").slice(0, 10);
    const prepared = [];
    for (const item of list) {
      const body = { ...item, user_id, role, duration_type, start_date };
      const error = validateTargetBody(body);
      if (error) return res.status(400).json({ message: `${item.target_type || "Target"}: ${error}`, target_type: item.target_type });
      if (item.target_type === "NEW_DISTRIBUTOR" && !Number.isInteger(Number(item.target_amount))) {
        return res.status(400).json({ message: "NEW_DISTRIBUTOR: Number of distributors must be a whole number", target_type: item.target_type });
      }
      const { rows: areaRows, error: areaError } = await resolveCollectionAreas(connection, body);
      if (areaError) return res.status(400).json({ message: `${item.target_type}: ${areaError}`, target_type: item.target_type });
      prepared.push({ body, areaRows });
    }

    // the same employee + type + duration + start date already has a target
    const existing = [];
    for (const p of prepared) {
      const id = await empTargetModel.findSameTarget(connection, {
        user_id, target_type: p.body.target_type, duration_type, start_date: day
      });
      if (id) existing.push(p.body.target_type);
    }
    if (existing.length) {
      return res.status(409).json({
        message: `Already assigned for this period: ${existing.map((t) => t.replace("_", " ")).join(", ")}. Edit the existing target instead.`,
        existing_types: existing
      });
    }

    const end_date = calculateEndDate(start_date, duration_type);
    const created_by = req.user.id;
    const created = [];

    await connection.beginTransaction();
    for (const { body, areaRows } of prepared) {
      const id = await empTargetModel.createEmployeeTarget(connection, {
        user_id, role, target_type: body.target_type, duration_type,
        start_date: day, end_date, target_amount: body.target_amount, created_by
      });
      await empTargetModel.insertTargetCategories(connection, id, categoriesFor(body.target_type, body.categories));
      await empTargetModel.insertTargetAreas(connection, id, areaRows);
      created.push({ id, target_type: body.target_type });
    }
    await connection.commit();

    return res.status(201).json({
      message: `${created.length} target${created.length > 1 ? "s" : ""} assigned successfully`,
      data: created
    });
  } catch (error) {
    try { await connection.rollback(); } catch (_) { /* not in a transaction */ }
    return res.status(500).json({ message: error.message });
  } finally {
    connection.release();
  }
};

// ================= MONTHS OF A TARGET =================
const sendMonths = (res, t) => res.status(200).json({
  success: true,
  data: {
    ...toTargetItem(t),
    user_id: t.user_id,
    user_name: t.user_name,
    role: t.role,
    editable: CF.isMultiMonth(t.duration_type),
    months: t.months || [],
    previous_months: t.previous_months || []
  }
});

// GET /employee-targets/:id/months (CRM)
exports.getTargetMonths = async (req, res) => {
  try {
    const t = await empTargetModel.getTargetMonths(Number(req.params.id));
    if (!t) return res.status(404).json({ success: false, message: "Target not found" });
    return sendMonths(res, t);
  } catch (error) {
    console.error("getTargetMonths error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch monthly targets" });
  }
};

// GET /my-employee-targets/:id/months (APK): own target or a target of someone in my team
exports.getMyTargetMonths = async (req, res) => {
  try {
    const t = await empTargetModel.getTargetMonths(Number(req.params.id));
    if (!t) return res.status(404).json({ success: false, message: "Target not found" });
    const ids = await getHierarchyIds(req.user.id);
    if (!ids.map(Number).includes(Number(t.user_id))) {
      return res.status(403).json({ success: false, message: "You can only view your own or your team's targets" });
    }
    return sendMonths(res, t);
  } catch (error) {
    console.error("getMyTargetMonths error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch monthly targets" });
  }
};

// PUT /employee-targets/:id/months  { months: [ { month_no, planned_amount } ] }
// planned_amount null (or equal to the month's equal share) -> the month goes back to the
// equal share of the original target. The original target amount is never changed.
exports.updateTargetMonths = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const id = Number(req.params.id);
    const target = await empTargetModel.getTargetCore(connection, id);
    if (!target) return res.status(404).json({ success: false, message: "Target not found" });
    if (!CF.isMultiMonth(target.duration_type)) {
      return res.status(400).json({ success: false, message: "Only Quarterly, Half-Yearly and Yearly targets have monthly targets to edit" });
    }

    const list = Array.isArray(req.body && req.body.months) ? req.body.months : [];
    if (!list.length) return res.status(400).json({ success: false, message: "No month changes given" });

    const isCount = CF.isCountType(target.target_type);
    const slices = CF.buildSlices(target.start_date, target.end_date, target.duration_type);
    const split = CF.defaultSplit(Number(target.target_amount), slices.length, isCount);
    const seen = new Set();
    const changes = [];

    for (const m of list) {
      const no = Number(m && m.month_no);
      if (!Number.isInteger(no) || no < 1 || no > slices.length) {
        return res.status(400).json({ success: false, message: `Invalid month_no ${m && m.month_no}` });
      }
      if (seen.has(no)) return res.status(400).json({ success: false, message: `Month ${no} given twice` });
      seen.add(no);

      const raw = m.planned_amount;
      if (raw === null || raw === undefined || raw === "") { changes.push({ month_no: no, planned_amount: null }); continue; }
      const amount = Number(raw);
      if (!Number.isFinite(amount) || amount < 0) {
        return res.status(400).json({ success: false, message: `${slices[no - 1].label}: amount must be 0 or more` });
      }
      if (isCount && !Number.isInteger(amount)) {
        return res.status(400).json({ success: false, message: `${slices[no - 1].label}: number of distributors must be a whole number` });
      }
      const value = CF.round2(amount);
      changes.push({ month_no: no, planned_amount: value === CF.round2(split[no - 1]) ? null : value });
    }

    await connection.beginTransaction();
    await monthsModel.saveOverrides(connection, id, changes, req.user.id);
    await connection.commit();

    const t = await empTargetModel.getTargetMonths(id);
    return sendMonths(res, t);
  } catch (error) {
    try { await connection.rollback(); } catch (_) { /* not in a transaction */ }
    if (error.code === "TM_TABLE_MISSING") {
      return res.status(503).json({ success: false, message: error.message });
    }
    console.error("updateTargetMonths error:", error);
    return res.status(500).json({ success: false, message: "Failed to save monthly targets" });
  } finally {
    connection.release();
  }
};

// controllers/teamLedger.controller.js — NEW (31 Dec 2026): Team Ledgers (CRM page + APK page).
//
// A senior manager picks an employee of his reporting team (filter by designation / role and by
// reporting manager), then sees that employee's (optionally his whole team's) distributors and
// retailers, a distributor's full details and its ledger report.
//
// GET /team-ledgers/employees?search=&job_role_id=&role_id=&manager_id=
//     -> employees the user may pick (his reporting team; everybody for Admin / VIEW_ALL_DISTRIBUTORS /
//        VIEW_FINANCIAL_REPORT), with designation, role, reporting manager and party counts
// GET /team-ledgers/distributors?employee_id=&include_team=1&search=&state_id=&district_id=&balance_type=&page=&limit=
//     -> the Dealer List rows (balance, overdue, credit limit, officer) of those employees
// GET /team-ledgers/retailers?employee_id=&include_team=1&search=&state_id=&district_id=&page=&limit=
//     (state_id / district_id NEW 1 Jan 2027, Package 10)
//     -> retailers (customers of type retailer) assigned to or created by those employees, with
//        their linked distributors
// GET /team-ledgers/location-filters?state_id=&kind=retailers -> State / District options
//     (kind=retailers NEW 1 Jan 2027, Package 10: the options of the retailers instead of the distributors)
// GET /team-ledgers/ledger/:ledger_id  -> full party details (same data as the APK "View Party Details")
// The ledger report itself is the existing GET /get-party-ledger-report (own / team ledger allowed).
const db = require("../config/db");
const userModel = require("../models/user.model");
const dealers = require("../models/dealerList.model");
const { resolveTeamScope, employeeUserIds, positiveId, truthy } = require("../utils/teamScope");
const { todayIST } = require("../utils/istDate");
const { customerLocationConditions, customerStateMatchExpr, norm } = require("../utils/ledgerLocationFilter"); // NEW (Package 10)

// NEW (Package 10): "this customer is a retailer of these users" (null = every retailer)
const retailerScope = (userIds) => (Array.isArray(userIds)
  ? { sql: `(c.created_by IN (?) OR EXISTS (SELECT 1 FROM retailer_assignments ra WHERE ra.retailer_id = c.id AND ra.employee_id IN (?)))`, params: [userIds, userIds] }
  : null);

// NEW (Package 10): State / District options of the retailers in scope (same shape as the distributors')
const retailerLocationFilters = async ({ userIds, stateId = null }) => {
  if (Array.isArray(userIds) && !userIds.length) return { states: [], districts: [], without_state: 0, without_district: 0, total: 0 };
  const sc = retailerScope(userIds);
  const w = ["c.type = 'retailer'", ...(sc ? [sc.sql] : [])];
  const p = sc ? sc.params : [];
  const [states] = await db.query(
    `SELECT gs.id AS id, gs.state_name AS name, COUNT(DISTINCT c.id) AS count
       FROM customers c
       INNER JOIN geo_states gs ON ${customerStateMatchExpr("c", "gs.id")}
      WHERE ${w.join(" AND ")}
      GROUP BY gs.id, gs.state_name
      ORDER BY gs.state_name ASC`,
    p,
  );
  const loc = customerLocationConditions({ stateId }, "c");
  const dw = stateId ? [...w, ...loc.sql, "gd.state_id = ?"] : w;
  const dp = stateId ? [...p, ...loc.params, stateId] : p;
  const [districts] = await db.query(
    `SELECT gd.id AS id, gd.district_name_english AS name, gd.state_id, COUNT(DISTINCT c.id) AS count
       FROM customers c
       INNER JOIN geo_districts gd ON ${norm("c.district")} <> '' AND ${norm("gd.district_name_english")} = ${norm("c.district")}
      WHERE ${dw.join(" AND ")}
      GROUP BY gd.id, gd.district_name_english, gd.state_id
      ORDER BY gd.district_name_english ASC`,
    dp,
  );
  const [[cnt]] = await db.query(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN NOT EXISTS (SELECT 1 FROM geo_states gs2 WHERE ${customerStateMatchExpr("c", "gs2.id")}) THEN 1 ELSE 0 END), 0) AS without_state,
            COALESCE(SUM(CASE WHEN NOT EXISTS (SELECT 1 FROM geo_districts gd2 WHERE ${norm("c.district")} <> '' AND ${norm("gd2.district_name_english")} = ${norm("c.district")}) THEN 1 ELSE 0 END), 0) AS without_district
       FROM customers c
      WHERE ${w.join(" AND ")}`,
    p,
  );
  const n = (v) => Number(v || 0);
  const shape = (r) => ({ id: Number(r.id), name: r.name || `#${r.id}`, count: n(r.count), ...(r.state_id ? { state_id: Number(r.state_id) } : {}) });
  return { states: states.map(shape), districts: districts.map(shape), without_state: n(cnt && cnt.without_state), without_district: n(cnt && cnt.without_district), total: n(cnt && cnt.total) };
};

const inactive = (res) => res.status(403).json({ success: false, message: "Your account is not active. Please contact admin." });
const fail = (res, e, what) => {
  if (e && e.status) return res.status(e.status).json({ success: false, message: e.message });
  console.error(`team ledgers ${what}:`, e);
  return res.status(500).json({ success: false, message: `Could not load ${what}` });
};
const pageOf = (q, def = 20, max = 100) => {
  const page = Math.max(parseInt(q.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || def, 1), max);
  return { page, limit, offset: (page - 1) * limit };
};

// GET /team-ledgers/employees
exports.getEmployees = async (req, res) => {
  try {
    const scope = await resolveTeamScope(req, { financialSeesAll: true });
    if (!scope) return inactive(res);
    const where = ["u.is_active = 1"];
    const params = [];
    if (!scope.seesAll) {
      where.push("u.id IN (?)");
      params.push(scope.teamIds);
    }
    const managerId = positiveId(req.query.manager_id);
    if (managerId) {
      if (!scope.seesAll && !scope.teamIds.includes(managerId)) {
        return res.status(403).json({ success: false, message: "This manager is not in your reporting team" });
      }
      const under = (await userModel.getSubordinateIds(managerId)).map(Number);
      where.push("u.id IN (?)");
      params.push(under);
    }
    const jobRoleId = positiveId(req.query.job_role_id);
    if (jobRoleId) {
      where.push("u.job_role_id = ?");
      params.push(jobRoleId);
    }
    const roleId = positiveId(req.query.role_id);
    if (roleId) {
      where.push("u.role_id = ?");
      params.push(roleId);
    }
    const search = String(req.query.search || "").trim().slice(0, 100);
    if (search) {
      where.push("(u.name LIKE ? OR u.contact_no LIKE ? OR jr.name LIKE ?)");
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    const [rows] = await db.query(
      `SELECT u.id, u.name, u.contact_no, u.reporting_under, m.name AS manager_name,
              u.job_role_id, jr.name AS job_role, u.role_id, r.name AS role, d.name AS department,
              (SELECT COUNT(*) FROM ledgers l JOIN account_groups ag ON ag.id = l.group_id AND ag.group_name = ?
                WHERE l.employee_under = u.id OR EXISTS (SELECT 1 FROM ledger_employee_assignments lea WHERE lea.ledger_id = l.id AND lea.user_id = u.id AND lea.is_active = 1)) AS distributor_count,
              (SELECT COUNT(*) FROM customers c WHERE c.type = 'retailer' AND (c.created_by = u.id
                  OR EXISTS (SELECT 1 FROM retailer_assignments ra WHERE ra.retailer_id = c.id AND ra.employee_id = u.id))) AS retailer_count,
              (SELECT COUNT(*) FROM users t WHERE t.reporting_under = u.id AND t.is_active = 1) AS direct_reports
         FROM users u
         LEFT JOIN users m ON m.id = u.reporting_under
         LEFT JOIN job_roles jr ON jr.id = u.job_role_id
         LEFT JOIN roles r ON r.id = u.role_id
         LEFT JOIN department d ON d.id = u.department_id
        WHERE ${where.join(" AND ")}
        ORDER BY u.name ASC
        LIMIT 1000`,
      [dealers.DEBTOR_GROUP, ...params],
    );
    const data = rows.map((x) => ({
      id: Number(x.id),
      name: x.name,
      contact_no: x.contact_no || "",
      job_role_id: x.job_role_id ? Number(x.job_role_id) : null,
      job_role: x.job_role || "",
      role_id: x.role_id ? Number(x.role_id) : null,
      role: x.role || "",
      department: x.department || "",
      manager_id: x.reporting_under ? Number(x.reporting_under) : null,
      manager_name: x.manager_name || "",
      direct_reports: Number(x.direct_reports || 0),
      distributor_count: Number(x.distributor_count || 0),
      retailer_count: Number(x.retailer_count || 0),
      is_me: Number(x.id) === Number(req.user.id),
    }));
    // filter options from the people the user may see (unfiltered by the chosen filters)
    const [opt] = await db.query(
      `SELECT DISTINCT jr.id AS job_role_id, jr.name AS job_role, r.id AS role_id, r.name AS role
         FROM users u
         LEFT JOIN job_roles jr ON jr.id = u.job_role_id
         LEFT JOIN roles r ON r.id = u.role_id
        WHERE u.is_active = 1 ${scope.seesAll ? "" : "AND u.id IN (?)"}`,
      scope.seesAll ? [] : [scope.teamIds],
    );
    const uniq = (list, id, name) => [...new Map(list.filter((o) => o[id]).map((o) => [Number(o[id]), { id: Number(o[id]), name: o[name] || "" }])).values()]
      .sort((a, b) => a.name.localeCompare(b.name));
    const [mgr] = await db.query(
      `SELECT DISTINCT m.id, m.name
         FROM users u JOIN users m ON m.id = u.reporting_under
        WHERE u.is_active = 1 AND m.is_active = 1 ${scope.seesAll ? "" : "AND m.id IN (?)"}
        ORDER BY m.name`,
      scope.seesAll ? [] : [scope.teamIds],
    );
    return res.status(200).json({
      success: true,
      scope: scope.seesAll ? "ALL" : "TEAM",
      has_team: scope.seesAll || (scope.teamIds || []).length > 1,
      options: {
        job_roles: uniq(opt, "job_role_id", "job_role"),
        roles: uniq(opt, "role_id", "role"),
        managers: mgr.map((m) => ({ id: Number(m.id), name: m.name })),
      },
      count: data.length,
      data,
    });
  } catch (e) {
    return fail(res, e, "the employees");
  }
};

// the user ids whose parties are shown (null = every party), or an error response
const idsFor = async (req) => {
  const scope = await resolveTeamScope(req, { financialSeesAll: true });
  if (!scope) return { inactive: true };
  const userIds = await employeeUserIds(scope, req.query.employee_id, truthy(req.query.include_team));
  return { scope, userIds };
};

// NEW (Package 16): a usable coordinate, or null (same rule as the Dealer List)
const gps = (v, max) => {
  const n = Number(v);
  return Number.isFinite(n) && n !== 0 && Math.abs(n) <= max ? n : null;
};

// GET /team-ledgers/distributors
exports.getDistributors = async (req, res) => {
  try {
    const s = await idsFor(req);
    if (s.inactive) return inactive(res);
    const { page, limit } = pageOf(req.query);
    const requested = String(req.query.balance_type || "").toLowerCase();
    const balanceType = ["debit", "credit", "overdue"].includes(requested) ? requested : "";
    const result = await dealers.listDealers({
      userIds: s.userIds,
      search: String(req.query.search || "").trim().slice(0, 100),
      balanceType,
      page,
      limit,
      stateId: positiveId(req.query.state_id),
      districtId: positiveId(req.query.district_id),
      today: todayIST(),
    });
    // NEW (2 Jan 2027, Package 16): is_mine, same rule as the Dealer List (primary or additional
    // employee = this user). The APK three-dot menu uses it for Order / Payment.
    const me = Number(req.user.id);
    const items = result.items.map((d) => ({
      ...d,
      is_mine: Number(d.officer_id) === me || (d.additional_employee_ids || []).includes(me),
    }));
    return res.status(200).json({
      success: true,
      scope: s.scope.seesAll ? "ALL" : "TEAM",
      // CHANGED (Package 16). Previous: data: { items: result.items, ... }
      data: { items, summary: result.summary, pagination: result.pagination },
    });
  } catch (e) {
    return fail(res, e, "the distributors");
  }
};

// GET /team-ledgers/location-filters?state_id=  -> State / District options of the parties in the
// user's scope (FIN / view-all: every party). Same data as GET /dealer-list/filters.
exports.getLocationFilters = async (req, res) => {
  try {
    const scope = await resolveTeamScope(req, { financialSeesAll: true });
    if (!scope) return inactive(res);
    // CHANGED (Package 10): ?kind=retailers -> the retailers' options. Previous (distributors only):
    // const data = await dealers.listLocationFilters({ userIds: scope.seesAll ? null : scope.teamIds, stateId: positiveId(req.query.state_id) });
    const forRetailers = String(req.query.kind || "").toLowerCase() === "retailers";
    const args = { userIds: scope.seesAll ? null : scope.teamIds, stateId: positiveId(req.query.state_id) };
    const data = forRetailers ? await retailerLocationFilters(args) : await dealers.listLocationFilters(args);
    return res.status(200).json({ success: true, data });
  } catch (e) {
    return fail(res, e, "the location filters");
  }
};

// GET /team-ledgers/retailers
exports.getRetailers = async (req, res) => {
  try {
    const s = await idsFor(req);
    if (s.inactive) return inactive(res);
    const { page, limit, offset } = pageOf(req.query);
    if (Array.isArray(s.userIds) && !s.userIds.length) {
      return res.status(200).json({ success: true, data: { items: [], pagination: { page, limit, total: 0, total_pages: 1 } } });
    }
    const where = ["c.type = 'retailer'"];
    const params = [];
    if (Array.isArray(s.userIds)) {
      where.push(`(c.created_by IN (?) OR EXISTS (SELECT 1 FROM retailer_assignments ra WHERE ra.retailer_id = c.id AND ra.employee_id IN (?)))`);
      params.push(s.userIds, s.userIds);
    }
    const search = String(req.query.search || "").trim().slice(0, 100);
    if (search) {
      where.push("(c.name LIKE ? OR c.firm_name LIKE ? OR c.contact_number LIKE ? OR c.area LIKE ? OR c.district LIKE ?)");
      const v = `%${search}%`;
      params.push(v, v, v, v, v);
    }
    // NEW (Package 10): State / District filter (the retailer's state / district text)
    const loc = customerLocationConditions({ stateId: positiveId(req.query.state_id), districtId: positiveId(req.query.district_id) }, "c");
    where.push(...loc.sql);
    params.push(...loc.params);
    const [[cnt]] = await db.query(`SELECT COUNT(*) AS total FROM customers c WHERE ${where.join(" AND ")}`, params);
    // CHANGED (Package 16): + alt_contact_number, address, firm_address, town, gst_number and the GPS of
    // the latest visit to the retailer, for the three-dot menu (View Party Details, Find Location, Contact)
    const [rows] = await db.query(
      `SELECT c.id, c.name, c.firm_name, c.contact_number, c.area, c.district, c.state, c.pincode, c.created_at,
              c.created_by, cu.name AS created_by_name,
              c.alt_contact_number, c.address, c.firm_address, c.town, c.gst_number,
              (SELECT v.latitude FROM visits v
                WHERE v.customer_id = c.id AND v.latitude IS NOT NULL AND v.longitude IS NOT NULL
                  AND v.latitude <> 0 AND v.longitude <> 0
                ORDER BY v.id DESC LIMIT 1) AS last_visit_lat,
              (SELECT v.longitude FROM visits v
                WHERE v.customer_id = c.id AND v.latitude IS NOT NULL AND v.longitude IS NOT NULL
                  AND v.latitude <> 0 AND v.longitude <> 0
                ORDER BY v.id DESC LIMIT 1) AS last_visit_lng,
              (SELECT GROUP_CONCAT(DISTINCT u2.name SEPARATOR ', ') FROM retailer_assignments ra2
                 JOIN users u2 ON u2.id = ra2.employee_id WHERE ra2.retailer_id = c.id) AS assigned_to,
              (SELECT GROUP_CONCAT(DISTINCT l.ledger_name SEPARATOR ', ') FROM retailer_distributors rd
                 JOIN ledgers l ON l.id = rd.distributor_ledger_id WHERE rd.retailer_id = c.id) AS distributors
         FROM customers c
         LEFT JOIN users cu ON cu.id = c.created_by
        WHERE ${where.join(" AND ")}
        ORDER BY c.name ASC, c.id ASC
        LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    const total = Number(cnt.total || 0);
    return res.status(200).json({
      success: true,
      data: {
        items: rows.map((r) => ({
          id: Number(r.id),
          name: r.name || "",
          firm_name: r.firm_name || "",
          contact_number: r.contact_number || "",
          area: r.area || "",
          district: r.district || "",
          state: r.state || "", // NEW (Package 10)
          pincode: r.pincode || "",
          created_by_name: r.created_by_name || "",
          assigned_to: r.assigned_to || "",
          distributors: r.distributors || "",
          created_at: r.created_at,
          // NEW (Package 16)
          alt_contact_number: r.alt_contact_number || "",
          address: r.address || "",
          firm_address: r.firm_address || "",
          town: r.town || "",
          gst_number: r.gst_number || "",
          latitude: gps(r.last_visit_lat, 90), // GPS of the latest visit to this retailer, or null
          longitude: gps(r.last_visit_lng, 180),
        })),
        pagination: { page, limit, total, total_pages: Math.max(1, Math.ceil(total / limit)) },
      },
    });
  } catch (e) {
    return fail(res, e, "the retailers");
  }
};

// services/incentive/management/reports.service.js — NEW (Incentive Management, Dec 2026)
// The prototype's 21 exportable registers (api.js REPORT_DEFS) plus the APK prototype's extra
// report types (State-Wise, Area-Wise, Sales, Collection, Approval, Crop Season), all read from
// your real tables. The six registers the prototype filled from stand-ins (targets, visits,
// distributors, ABS, crop-wise, product-wise) read visits, distributors, abs_* and targets.
// Every register is limited to the caller's scope. Formats: json, csv (with BOM), xls
// (Excel-compatible HTML), print (HTML page with a Print button).
const db = require("../../../config/db");
const C = require("../incentiveConstants");
const V = require("./constants");
const P = require("../periodService");
const calcs = require("./calculation.service");
const B1SRC = require("../../../models/incentive/incentiveSource.model");
const views = require("./views.service");
const { monthKey, monthPeriod, currentMonth, date, posInt } = require("./common");
const { bad, notFound, forbidden } = require("../incentiveError");
const { context } = require("./access");
const VC = require("../../../utils/voucherCancel"); // NEW (Dec 2026)

const f2 = (x) => Number(x || 0).toFixed(2);
const ymd = (v) => (v ? String(v).replace("T", " ").slice(0, 10) : "");
const rangeOf = (q) => {
  if (q.from || q.to) return { start: date(q.from, "From", { allowNull: false }), end: date(q.to, "To", { allowNull: false }) };
  if (q.month) { const p = monthPeriod(monthKey(q.month)); return { start: p.start, end: p.end }; }
  return null;
};
const scopeWhere = (ctx, col, params) => {
  if (ctx.scope.all) return "";
  params.push(ctx.scope.employeeIds.length ? ctx.scope.employeeIds : [0]);
  return ` AND ${col} IN (?)`;
};
const calcRows = (ctx, q) => calcs.listRows(db, ctx, { month: q.month || null, from: q.from || null, to: q.to || null, employee_id: q.employee_id || null, scheme_id: q.scheme_id || null, status: q.status || null });
const group = (rows, keyFn, init, add) => { const m = new Map(); rows.forEach((r) => { const k = keyFn(r); if (!m.has(k)) m.set(k, init(r)); add(m.get(k), r); }); return [...m.values()]; };

const REPORTS = {
  "incentive-register": { title: "Incentive Register", headers: ["Employee", "Desig", "Scheme", "Period", "Method", "Gross ₹", "Adjustment ₹", "Final ₹", "Status"],
    build: async (ctx, q) => (await calcRows(ctx, q)).map((c) => [c.employee_name, c.desig, c.scheme_name, c.period_label, c.method, f2(c.gross_amount), f2(c.adjustment_amount), f2(c.final_amount), c.status]) },
  "employee-wise": { title: "Employee-wise Incentive Summary", headers: ["Employee", "Desig", "Records", "Total ₹", "Paid ₹", "Pending ₹"],
    build: async (ctx, q) => group(await calcRows(ctx, q), (c) => c.employee_id, (c) => ({ n: c.employee_name, d: c.desig, k: 0, t: 0, p: 0 }), (g, c) => { g.k += 1; g.t += c.final_amount; if (c.status === "Paid") g.p += c.final_amount; })
      .map((g) => [g.n, g.d, g.k, f2(g.t), f2(g.p), f2(g.t - g.p)]) },
  "scheme-wise": { title: "Scheme-wise Incentive Summary", headers: ["Scheme Code", "Scheme", "Category", "Records", "Total ₹"],
    build: async (ctx, q) => group(await calcRows(ctx, q), (c) => c.scheme_id, (c) => ({ code: c.scheme_code, n: c.scheme_name, cat: c.category, k: 0, t: 0 }), (g, c) => { g.k += 1; g.t += c.final_amount; })
      .map((g) => [g.code, g.n, g.cat, g.k, f2(g.t)]) },
  "monthly-summary": { title: "Monthly Incentive Summary", headers: ["Month", "Records", "Gross ₹", "Final ₹", "Paid ₹"],
    build: async (ctx, q) => group(await calcRows(ctx, { ...q, month: null }), (c) => c.period_start.slice(0, 7), (c) => ({ m: c.period_start.slice(0, 7), k: 0, g: 0, f: 0, p: 0 }), (g, c) => { g.k += 1; g.g += c.gross_amount; g.f += c.final_amount; if (c.status === "Paid") g.p += c.final_amount; })
      .sort((a, b) => a.m.localeCompare(b.m)).map((g) => [g.m, g.k, f2(g.g), f2(g.f), f2(g.p)]) },
  "payout-register": { title: "Payout Register", headers: ["Payment ID", "Date", "Employee", "Scheme", "Period", "Mode", "Amount ₹", "Status", "Reference"],
    build: async (ctx, q) => {
      const params = []; const r = rangeOf(q);
      let w = "WHERE 1 = 1";
      if (r) { w += " AND x.payment_date >= ? AND x.payment_date <= ?"; params.push(r.start, r.end); }
      w += scopeWhere(ctx, "x.employee_id", params);
      const [rows] = await db.query(`SELECT x.id, x.payment_date, u.name, s.name AS scheme, c.period_label, x.payment_mode, x.amount, x.status, x.reference FROM incentive_payouts x INNER JOIN incentive_calculations c ON c.id = x.calculation_id INNER JOIN incentive_schemes s ON s.id = c.scheme_id INNER JOIN users u ON u.id = x.employee_id ${w} ORDER BY x.id DESC LIMIT 5000`, params);
      return rows.map((x) => [x.id, ymd(x.payment_date), x.name, x.scheme, x.period_label, x.payment_mode, f2(x.amount), V.PAYOUT_STATUS_LABEL[x.status], x.reference || ""]);
    } },
  "pending-approvals": { title: "Pending Approvals", headers: ["Employee", "Scheme", "Period", "Final ₹", "Status", "Updated"],
    build: async (ctx, q) => (await calcRows(ctx, q)).filter((c) => ["Provisional", "Pending Verification", "Verified", "Pending Approval", "On Hold", "Disputed"].includes(c.status)).map((c) => [c.employee_name, c.scheme_name, c.period_label, f2(c.final_amount), c.status, ymd(c.updated_at || c.created_at)]) },
  "budget-utilization": { title: "Budget Utilization", headers: ["Scope", "Key", "Budget ₹", "Used ₹", "Balance ₹", "Utilization %"],
    build: async (ctx, q, req) => { const b = await require("./finance.service").getBudget(req, { month: q.month }); return [...b.monthly, ...b.seasonal, ...b.scheme].map((x) => [x.scope, x.key, f2(x.amount), f2(x.used), f2(x.balance), x.utilization_pct === null ? "—" : `${x.utilization_pct.toFixed(1)}%`]); } },
  "target-achievement": { title: "Target Achievement", headers: ["Employee", "Target Type", "Target", "Assigned", "Actual", "Achievement %", "Status"],
    build: async (ctx, q) => (await views.targetRows(db, ctx, { month: q.month, employee_id: q.employee_id })).map((t) => [t.employee_name, t.target_type, t.target_name, t.assigned, t.actual, t.achievement_pct === null ? "—" : t.achievement_pct.toFixed(1), t.status]) },
  "crop-wise": { title: "Crop-wise ABS Performance", headers: ["Crop", "Bookings", "Packets", "Amount ₹", "Confirmed"],
    build: async (ctx, q) => {
      const params = []; const r = rangeOf(q);
      let w = "WHERE b.is_deleted = 0";
      if (r) { w += " AND b.booking_date >= ? AND b.booking_date <= ?"; params.push(r.start, r.end); }
      w += scopeWhere(ctx, "b.booked_by", params);
      params.push(C.ABS_DEFAULT_STATUSES);
      const [rows] = await db.query(
        `SELECT COALESCE(cr.crop_name, 'Crop not set') AS crop, COUNT(DISTINCT b.id) AS bookings, SUM(i.qty) AS packets, SUM(i.amount) AS amount,
                COUNT(DISTINCT CASE WHEN b.status IN (?) THEN b.id END) AS confirmed
           FROM abs_bookings b INNER JOIN abs_booking_items i ON i.booking_id = b.id
           INNER JOIN stock_items st ON st.id = i.stock_item_id LEFT JOIN crops cr ON cr.id = st.crop_id
          ${w} GROUP BY COALESCE(cr.crop_name, 'Crop not set') ORDER BY packets DESC`,
        [params.pop(), ...params] // the status list is used in the SELECT, before the WHERE parameters
      );
      return rows.map((x) => [x.crop, Number(x.bookings), Number(x.packets) || 0, f2(x.amount), Number(x.confirmed)]);
    } },
  "product-wise": { title: "Product-wise Achievement", headers: ["Product", "Group", "Bookings", "Packets", "Amount ₹"],
    build: async (ctx, q) => {
      const params = []; const r = rangeOf(q);
      let w = "WHERE b.is_deleted = 0";
      if (r) { w += " AND b.booking_date >= ? AND b.booking_date <= ?"; params.push(r.start, r.end); }
      w += scopeWhere(ctx, "b.booked_by", params);
      const [rows] = await db.query(
        `SELECT st.item_name AS product, sg.name AS grp, COUNT(DISTINCT b.id) AS bookings, SUM(i.qty) AS packets, SUM(i.amount) AS amount
           FROM abs_bookings b INNER JOIN abs_booking_items i ON i.booking_id = b.id
           INNER JOIN stock_items st ON st.id = i.stock_item_id LEFT JOIN stock_groups sg ON sg.id = st.stock_group_id
          ${w} GROUP BY st.id, st.item_name, sg.name ORDER BY packets DESC`, params);
      return rows.map((x) => [x.product, x.grp || "", Number(x.bookings), Number(x.packets) || 0, f2(x.amount)]);
    } },
  "item-wise": { title: "Item-wise Incentive Mapping", headers: ["Item", "Scheme", "Method", "Config"],
    build: async () => {
      const [rows] = await db.query(
        `SELECT st.item_name, s.name AS scheme, v.method_v2, v.config_json
           FROM incentive_scheme_products m INNER JOIN incentive_schemes s ON s.id = m.scheme_id AND m.version = s.current_version
           INNER JOIN incentive_scheme_versions v ON v.scheme_id = s.id AND v.version = s.current_version
           LEFT JOIN stock_items st ON st.id = m.stock_item_id
          WHERE s.status <> 'ARCHIVED' ORDER BY st.item_name`);
      return rows.map((x) => { let cfg = {}; try { cfg = (JSON.parse(x.config_json) || {}).cfg || {}; } catch (e) { cfg = {}; } return [x.item_name || "", x.scheme, x.method_v2 || "", JSON.stringify(cfg).slice(0, 80)]; });
    } },
  "visit-register": { title: "Visit Register", headers: ["Date", "Employee", "Party", "Purpose", "Duration (min)", "GPS", "Status"],
    build: async (ctx, q) => {
      const r = rangeOf(q) || monthPeriod(monthKey(q.month || P.todayIst().slice(0, 7)));
      const off = await P.sessionOffsetMinutes(db);
      const params = [P.istDayStartInSession(r.start, off), P.istDayEndInSession(r.end, off)];
      let w = "WHERE v.created_at >= ? AND v.created_at < ?";
      w += scopeWhere(ctx, "v.user_id", params);
      if (q.employee_id) { w += " AND v.user_id = ?"; params.push(posInt(q.employee_id, "Employee")); }
      const [rows] = await db.query(`SELECT v.created_at, u.name, c.name AS party, v.visit_purpose, v.visit_duration_seconds, v.latitude, v.verification_status FROM visits v INNER JOIN users u ON u.id = v.user_id LEFT JOIN customers c ON c.id = v.customer_id ${w} ORDER BY v.created_at DESC LIMIT 5000`, params);
      return rows.map((x) => [P.sessionTsToIstDate(x.created_at, off), x.name, x.party || "", x.visit_purpose || "", x.visit_duration_seconds === null || x.visit_duration_seconds === undefined ? "" : Math.round(Number(x.visit_duration_seconds) / 60), x.latitude === null || x.latitude === undefined ? "No" : "Yes", x.verification_status]);
    } },
  "distributor-register": { title: "Distributor Pipeline", headers: ["Date", "Employee", "Distributor", "Stage", "State"],
    build: async (ctx, q) => {
      const r = rangeOf(q) || monthPeriod(monthKey(q.month || P.todayIst().slice(0, 7)));
      const off = await P.sessionOffsetMinutes(db);
      const params = [P.istDayStartInSession(r.start, off), P.istDayEndInSession(r.end, off)];
      let w = "WHERE d.created_at >= ? AND d.created_at < ?";
      w += scopeWhere(ctx, "d.created_by", params);
      const [rows] = await db.query(`SELECT d.created_at, u.name, d.firm_name, d.approving_date, d.state FROM distributors d LEFT JOIN users u ON u.id = d.created_by ${w} ORDER BY d.created_at DESC LIMIT 5000`, params);
      return rows.map((x) => [P.sessionTsToIstDate(x.created_at, off), x.name || "", x.firm_name || "", x.approving_date ? "Distributor Approved" : "Distributor Created", x.state || ""]);
    } },
  "abs-register": { title: "ABS Booking Register", headers: ["Booked On", "Employee", "Crop", "Product", "Packets", "Amount ₹", "Advance", "Status"],
    build: async (ctx, q) => {
      const params = []; const r = rangeOf(q);
      let w = "WHERE b.is_deleted = 0";
      if (r) { w += " AND b.booking_date >= ? AND b.booking_date <= ?"; params.push(r.start, r.end); }
      w += scopeWhere(ctx, "b.booked_by", params);
      if (q.employee_id) { w += " AND b.booked_by = ?"; params.push(posInt(q.employee_id, "Employee")); }
      const [rows] = await db.query(
        `SELECT b.booking_date, u.name, cr.crop_name, st.item_name, i.qty, i.amount, b.status,
                EXISTS (SELECT 1 FROM abs_payments p WHERE p.booking_id = b.id AND p.status = 'POSTED') AS advance
           FROM abs_bookings b INNER JOIN abs_booking_items i ON i.booking_id = b.id INNER JOIN users u ON u.id = b.booked_by
           INNER JOIN stock_items st ON st.id = i.stock_item_id LEFT JOIN crops cr ON cr.id = st.crop_id
          ${w} ORDER BY b.booking_date DESC, b.id DESC LIMIT 5000`, params);
      return rows.map((x) => [ymd(x.booking_date), x.name, x.crop_name || "", x.item_name || "", Number(x.qty) || 0, f2(x.amount), Number(x.advance) ? "Yes" : "No", x.status]);
    } },
  "team-summary": { title: "Team Incentive Summary", headers: ["Manager", "Team", "Records", "Total ₹"],
    build: async (ctx, q) => {
      const rows = await calcRows(ctx, q);
      const out = [];
      const managers = [...new Set(rows.map((c) => c.employee_id))];
      const [users] = managers.length ? await db.query("SELECT u.id, u.reporting_under, m.name AS manager FROM users u LEFT JOIN users m ON m.id = u.reporting_under WHERE u.id IN (?)", [managers]) : [[]];
      const mgrOf = new Map(users.map((u) => [Number(u.id), { id: u.reporting_under, name: u.manager }]));
      group(rows.filter((c) => mgrOf.get(c.employee_id) && mgrOf.get(c.employee_id).id), (c) => mgrOf.get(c.employee_id).id, (c) => ({ n: mgrOf.get(c.employee_id).name, team: new Set(), k: 0, t: 0 }), (g, c) => { g.team.add(c.employee_id); g.k += 1; g.t += c.final_amount; })
        .forEach((g) => out.push([g.n, g.team.size, g.k, f2(g.t)]));
      return out.sort((a, b) => Number(b[3]) - Number(a[3]));
    } },
  "designation-wise": { title: "Designation-wise Incentive Summary", headers: ["Designation", "Records", "Total ₹", "Avg ₹"],
    build: async (ctx, q) => group(await calcRows(ctx, q), (c) => c.desig || "—", (c) => ({ d: c.desig || "—", k: 0, t: 0 }), (g, c) => { g.k += 1; g.t += c.final_amount; }).map((g) => [g.d, g.k, f2(g.t), f2(g.t / g.k)]) },
  "disputes-report": { title: "Disputes Report", headers: ["ID", "Raised", "Employee", "Scheme", "Period", "Amount ₹", "Reason", "Status"],
    build: async (ctx, q) => {
      const params = []; const r = rangeOf(q);
      let w = "WHERE 1 = 1";
      if (r) { w += " AND x.raised_at >= ? AND x.raised_at < DATE_ADD(?, INTERVAL 1 DAY)"; params.push(r.start, r.end); }
      w += scopeWhere(ctx, "x.employee_id", params);
      const [rows] = await db.query(`SELECT x.id, x.raised_at, u.name, s.name AS scheme, c.period_label, x.amount, x.reason, x.status FROM incentive_disputes x INNER JOIN incentive_calculations c ON c.id = x.calculation_id INNER JOIN incentive_schemes s ON s.id = c.scheme_id INNER JOIN users u ON u.id = x.employee_id ${w} ORDER BY x.id DESC LIMIT 5000`, params);
      return rows.map((x) => [x.id, ymd(x.raised_at), x.name, x.scheme, x.period_label, f2(x.amount), x.reason, V.DISPUTE_STATUS_LABEL[x.status]]);
    } },
  "adjustments-report": { title: "Adjustments Report", headers: ["ID", "Date", "Calculation", "Amount ₹", "Reason", "Status", "By"],
    build: async (ctx, q) => {
      const params = []; const r = rangeOf(q);
      let w = "WHERE 1 = 1";
      if (r) { w += " AND x.created_at >= ? AND x.created_at < DATE_ADD(?, INTERVAL 1 DAY)"; params.push(r.start, r.end); }
      w += scopeWhere(ctx, "c.employee_id", params);
      const [rows] = await db.query(`SELECT x.id, x.created_at, x.calculation_id, x.amount, x.reason, x.status, u.name AS by_name FROM incentive_adjustments x INNER JOIN incentive_calculations c ON c.id = x.calculation_id LEFT JOIN users u ON u.id = x.created_by ${w} ORDER BY x.id DESC LIMIT 5000`, params);
      return rows.map((x) => [x.id, ymd(x.created_at), x.calculation_id, f2(x.amount), x.reason, V.ADJ_STATUS_LABEL[x.status], x.by_name || ""]);
    } },
  "incentive-statement": { title: "Employee Incentive Statement (All Periods)", headers: ["Employee", "Desig", "Scheme", "Period", "Gross ₹", "Adj ₹", "Final ₹", "Status", "Paid ₹"],
    build: async (ctx, q) => (await calcRows(ctx, q)).sort((a, b) => String(a.employee_name).localeCompare(String(b.employee_name)) || a.period_start.localeCompare(b.period_start))
      .map((c) => [c.employee_name, c.desig, c.scheme_name, c.period_label, f2(c.gross_amount), f2(c.adjustment_amount), f2(c.final_amount), c.status, c.status === "Paid" ? f2(c.final_amount) : "0.00"]) },
  "audit-trail": { title: "Incentive Audit Trail Export", headers: ["When", "User", "Action", "Entity", "Entity ID", "Detail"],
    build: async (ctx, q, req) => (await views.audit(req, { limit: 1000 })).filter((a) => { const d = ymd(a.at); const r = rangeOf(q); return !r || (d >= r.start && d <= r.end); }).map((a) => [String(a.at || "").replace("T", " ").slice(0, 19), a.user_name || a.user_id, a.action, a.entity, a.entity_id || "", String(a.detail || "").slice(0, 200)]) },
  "rewards-report": { title: "Unlocked Rewards & Gifts", headers: ["ID", "Employee", "Scheme", "Period", "Reward", "Type", "Status"],
    build: async (ctx, q) => {
      const params = [];
      let w = "WHERE 1 = 1";
      if (q.employee_id) { w += " AND x.employee_id = ?"; params.push(posInt(q.employee_id, "Employee")); }
      w += scopeWhere(ctx, "x.employee_id", params);
      const [rows] = await db.query(`SELECT x.id, u.name, s.name AS scheme, x.period_start, x.period_end, x.reward_details, x.reward_type, x.status FROM incentive_rewards x INNER JOIN users u ON u.id = x.employee_id INNER JOIN incentive_schemes s ON s.id = x.scheme_id ${w} ORDER BY x.id DESC LIMIT 5000`, params);
      return rows.map((x) => [x.id, x.name, x.scheme, `${ymd(x.period_start)} → ${ymd(x.period_end)}`, x.reward_details, x.reward_type || "", V.REWARD_STATUS_LABEL[x.status]]);
    } },
  // ---- APK prototype report types (State-Wise, Area-Wise, Sales, Collection, Approval, Crop Season)
  "state-wise": { title: "State-wise Incentive Summary", headers: ["State", "Employees", "Records", "Total ₹", "Paid ₹"],
    build: async (ctx, q) => group(await calcRows(ctx, q), (c) => c.state || "State not set", (c) => ({ s: c.state || "State not set", e: new Set(), k: 0, t: 0, p: 0 }), (g, c) => { g.e.add(c.employee_id); g.k += 1; g.t += c.final_amount; if (c.status === "Paid") g.p += c.final_amount; }).map((g) => [g.s, g.e.size, g.k, f2(g.t), f2(g.p)]) },
  "area-wise": { title: "Area-wise Incentive Summary", headers: ["Area", "Employees", "Records", "Total ₹", "Paid ₹"], // users.area (decision 35)
    build: async (ctx, q) => group(await calcRows(ctx, q), (c) => c.area || "Area not set", (c) => ({ s: c.area || "Area not set", e: new Set(), k: 0, t: 0, p: 0 }), (g, c) => { g.e.add(c.employee_id); g.k += 1; g.t += c.final_amount; if (c.status === "Paid") g.p += c.final_amount; }).map((g) => [g.s, g.e.size, g.k, f2(g.t), f2(g.p)]) },
  "sales-register": { title: "Sales Register (incentive basis)", headers: ["Date", "Voucher", "Employee", "Subtotal ₹ (pre-tax)", "Status"],
    build: async (ctx, q) => {
      const r = rangeOf(q) || monthPeriod(monthKey(q.month || P.todayIst().slice(0, 7)));
      const params = [r.start, r.end];
      let w = "WHERE s.sales_date >= ? AND s.sales_date <= ?";
      w += scopeWhere(ctx, "COALESCE(s.assign_employee_id, s.employee_under_id)", params);
      const [rows] = await db.query(`SELECT s.sales_date, s.voucher_no, u.name, s.subtotal, s.status FROM sales s LEFT JOIN users u ON u.id = COALESCE(s.assign_employee_id, s.employee_under_id) ${w} ORDER BY s.sales_date DESC, s.id DESC LIMIT 5000`, params);
      return rows.map((x) => [ymd(x.sales_date), x.voucher_no || "", x.name || "", f2(x.subtotal), x.status]);
    } },
  "collection-register": { title: "Collection Register (incentive basis)", headers: ["Date", "Voucher", "Employee", "Amount ₹"],
    build: async (ctx, q) => {
      const r = rangeOf(q) || monthPeriod(monthKey(q.month || P.todayIst().slice(0, 7)));
      const params = [r.start, r.end];
      let w = `WHERE x.receipt_date >= ? AND x.receipt_date <= ? AND ${VC.active("RECEIPT", "x.id")}`; // CHANGED (Dec 2026): no cancelled receipts
      w += scopeWhere(ctx, "x.employee_under_id", params);
      const [rows] = await db.query(`SELECT x.receipt_date, x.voucher_no, u.name, x.total_amount FROM receipts x LEFT JOIN users u ON u.id = x.employee_under_id ${w} ORDER BY x.receipt_date DESC, x.id DESC LIMIT 5000`, params);
      return rows.map((x) => [ymd(x.receipt_date), x.voucher_no || "", x.name || "", f2(x.total_amount)]);
    } },
  "approval-register": { title: "Approval Register", headers: ["When", "Employee", "Scheme", "Period", "Level", "Action", "By", "Remarks", "Amount ₹"],
    build: async (ctx, q) => {
      const params = []; const r = rangeOf(q);
      let w = "WHERE 1 = 1";
      if (r) { w += " AND h.created_at >= ? AND h.created_at < DATE_ADD(?, INTERVAL 1 DAY)"; params.push(r.start, r.end); }
      w += scopeWhere(ctx, "c.employee_id", params);
      const [rows] = await db.query(`SELECT h.created_at, u.name, s.name AS scheme, c.period_label, h.level_name, h.action, a.name AS actor, h.remarks, h.amount FROM incentive_approval_history h INNER JOIN incentive_calculations c ON c.id = h.calculation_id INNER JOIN incentive_schemes s ON s.id = c.scheme_id INNER JOIN users u ON u.id = c.employee_id LEFT JOIN users a ON a.id = h.actor_id ${w} ORDER BY h.id DESC LIMIT 5000`, params);
      return rows.map((x) => [String(x.created_at || "").replace("T", " ").slice(0, 19), x.name, x.scheme, x.period_label, x.level_name || "", x.action, x.actor || "System", x.remarks || "", f2(x.amount)]);
    } },
  "crop-season": { title: "Crop Season Incentive", headers: ["Scheme", "Season", "Employee", "Period", "Final ₹", "Status"],
    build: async (ctx, q) => {
      const rows = (await calcRows(ctx, q)).filter((c) => c.category === "Crop Season");
      const [seasonal] = await db.query("SELECT id, season_label FROM incentive_schemes WHERE is_seasonal = 1");
      const label = new Map(seasonal.map((s) => [Number(s.id), s.season_label]));
      const extra = (await calcRows(ctx, q)).filter((c) => c.category !== "Crop Season" && label.has(c.scheme_id));
      return [...rows, ...extra].map((c) => [c.scheme_name, label.get(c.scheme_id) || "", c.employee_name, c.period_label, f2(c.final_amount), c.status]);
    } },
  // Moved from the old "Unattributed Credit Notes" page (same query, incentiveSource.model.js):
  // approved credit notes that cannot be credited to any employee — listed so they are never
  // silently ignored. Not limited to the caller's team: these notes have no employee.
  "unattributed-credit-notes": { title: "Unattributed Credit Notes", headers: ["Date", "Credit Note", "Customer", "Original Sale", "Subtotal ₹ (pre-tax)", "Total ₹"],
    build: async (ctx, q) => {
      const r = rangeOf(q) || monthPeriod(currentMonth());
      const rows = await B1SRC.unattributedCreditNotes(db, { start: r.start, end: r.end });
      return rows.map((x) => [ymd(x.credit_note_date), x.voucher_no || `#${x.id}`, x.customer_name || "", x.original_sale_voucher_no || "", f2(x.subtotal), f2(x.total_amount)]);
    } },
};

const list = async (req) => {
  const ctx = await context(req);
  if (!ctx.management) throw forbidden("You do not have permission to view incentive reports.");
  return Object.entries(REPORTS).map(([key, d]) => ({ key, title: d.title, headers: d.headers }));
};

const run = async (req, name, q = {}) => {
  const ctx = await context(req);
  if (!ctx.management) throw forbidden("You do not have permission to view incentive reports.");
  const def = REPORTS[name];
  if (!def) throw notFound(`Report "${name}" (GET /incentives/manage/reports lists the available reports)`);
  if (q.from && !q.to) throw bad("Give both From and To.");
  const rows = await def.build(ctx, q, req);
  return { key: name, title: def.title, headers: def.headers, rows, generated_at: new Date().toISOString() };
};

// ---- export formats (written by the controller) ---------------------------------------------
const esc = (v) => String(v === null || v === undefined ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const toCsv = (r) => {
  const cell = (v) => { const s = String(v === null || v === undefined ? "" : v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return `﻿${[r.headers, ...r.rows].map((row) => row.map(cell).join(",")).join("\r\n")}`;
};
const toXls = (r) => `<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="utf-8"></head><body><h3>${esc(r.title)}</h3><table border="1"><thead><tr>${r.headers.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${r.rows.map((row) => `<tr>${row.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></body></html>`;
const toPrint = (r) => `<!doctype html><html><head><meta charset="utf-8"><title>${esc(r.title)}</title><style>body{font-family:Georgia,serif;font-size:12px;color:#123}h1{font-size:16px;border-bottom:3px solid #0E5A36;padding-bottom:6px}table{border-collapse:collapse;width:100%}th{background:#0E5A36;color:#fff;text-align:left;padding:6px 8px;font-size:11px}td{border-bottom:1px solid #ddd;padding:6px 8px}tr:nth-child(even){background:#f4faf6}@media print{button{display:none}}</style></head><body><button onclick="window.print()">Print</button><h1>Jamidara Seeds Corporation — ${esc(r.title)}</h1><table><thead><tr>${r.headers.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${r.rows.map((row) => `<tr>${row.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></body></html>`;

module.exports = { list, run, toCsv, toXls, toPrint, REPORTS };

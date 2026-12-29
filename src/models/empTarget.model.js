const db = require("../config/db");
const { newDistributorOwnerSql } = require("../utils/ledgerOwner"); // NEW (Dec 2026)
const VC = require("../utils/voucherCancel"); // NEW (Dec 2026): cancelled vouchers never count

// Shared SELECT for list + single. Dates are formatted in SQL to avoid timezone shifts.
const TARGET_SELECT = `
  et.id,
  et.user_id,
  u.name AS user_name,
  et.role,
  et.target_type,
  et.duration_type,
  DATE_FORMAT(et.start_date, '%Y-%m-%d') AS start_date,
  DATE_FORMAT(et.end_date, '%Y-%m-%d') AS end_date,
  et.target_amount,
  et.created_at,
  GROUP_CONCAT(etc.category_id) AS category_ids
`;

// ================= COLLECTION (area-aware) =================
// l = the customer ledger of a receipt entry. Every area row stores its full path,
// so the most specific filled column decides the level it is matched at.
// ================= COLLECTION (target's own areas) =================
// l = the customer ledger of a receipt entry. Every stored area keeps its full path,
// so the most specific filled column decides the level it is matched at.
const AREA_MATCH = `
  EXISTS (
    SELECT 1
    FROM employee_target_areas a
    WHERE a.employee_target_id = ?
      AND (
           (a.village_id  IS NOT NULL AND a.village_id  = l.village_id)
        OR (a.village_id  IS NULL AND a.tehsil_id   IS NOT NULL AND a.tehsil_id   = l.tehsil_id)
        OR (a.tehsil_id   IS NULL AND a.district_id IS NOT NULL AND a.district_id = l.district_id)
        OR (a.district_id IS NULL AND a.state_id    IS NOT NULL AND a.state_id    = l.state_id)
      )
  )
`;

// Returns { achieved, scope, unmapped, areaCount }
//  scope "ALL"   -> the target has no areas: every receipt of the employee (original behaviour)
//  scope "AREAS" -> only receipt entries from customers inside the target's areas
//  unmapped      -> amount from customers that could not be matched because they have no
//                   geography at the level the target's areas are set at
const getCollectionAchievement = async ({ id, user_id, start_date, end_date }) => {
  const [[areas]] = await db.query(
    `
    SELECT
      COUNT(*) AS area_count,
      COALESCE(SUM(village_id IS NOT NULL), 0) AS villages,
      COALESCE(SUM(village_id IS NULL AND tehsil_id IS NOT NULL), 0) AS tehsils,
      COALESCE(SUM(tehsil_id IS NULL AND district_id IS NOT NULL), 0) AS districts
    FROM employee_target_areas
    WHERE employee_target_id = ?
    `,
    [id || 0]
  );

  // ---------- no areas on this target: all of the employee's receipts ----------
  if (!Number(areas.area_count)) {
    const [rows] = await db.query(
      `
      SELECT COALESCE(SUM(r.total_amount), 0) AS achieved
      FROM receipts r
      WHERE r.employee_under_id = ?
        AND r.receipt_date >= ?
        AND r.receipt_date < DATE_ADD(?, INTERVAL 1 DAY)
        AND ${VC.active("RECEIPT", "r.id")}
      `,
      [user_id, start_date, end_date]
    );

    return { achieved: Number(rows[0].achieved), scope: "ALL", unmapped: 0, areaCount: 0 };
  }

  // ---------- areas on this target: only customers inside them ----------
  // level the customers must be mapped at (fixed list, never user input)
  const unitColumn =
    Number(areas.villages) > 0 ? "village_id"
    : Number(areas.tehsils) > 0 ? "tehsil_id"
    : Number(areas.districts) > 0 ? "district_id"
    : "state_id";

  const [rows] = await db.query(
    `
    SELECT
      COALESCE(SUM(CASE WHEN ${AREA_MATCH} THEN re.amount ELSE 0 END), 0) AS achieved,
      COALESCE(SUM(CASE WHEN NOT (${AREA_MATCH}) AND l.${unitColumn} IS NULL
                        THEN re.amount ELSE 0 END), 0) AS unmapped
    FROM receipts r
    INNER JOIN receipt_entries re ON re.receipt_id = r.id
    INNER JOIN ledgers l ON l.id = re.ledger_id
    WHERE r.employee_under_id = ?
      AND r.receipt_date >= ?
      AND r.receipt_date < DATE_ADD(?, INTERVAL 1 DAY)
      AND ${VC.active("RECEIPT", "r.id")}
    `,
    [id, id, user_id, start_date, end_date]
  );

  return {
    achieved: Number(rows[0].achieved),
    scope: "AREAS",
    unmapped: Number(rows[0].unmapped),
    areaCount: Number(areas.area_count)
  };
};

// ================= NEW (Dec 2026): SALES RETURNS (credit notes) =================
// Same rules as Incentives (models/incentive/incentiveSource.model.js, decisions B1 / B1a):
//  - only ACTIVE credit notes (an APK / CRM credit note request counts once it is posted)
//  - counted on the credit note's OWN date
//  - employee: the credit note's assigned employee -> its employee-under -> the original
//    invoice's assigned employee -> the invoice's employee-under
//  - pre-tax: with categories, only returned items of those categories (item amount);
//    without categories, the credit note subtotal
const CN_EMPLOYEE = "COALESCE(cn.assign_employee_id, cn.employee_under_id, os.assign_employee_id, os.employee_under_id)";

const getSaleReturns = async ({ user_id, start_date, end_date }, categoryIds) => {
  let rows;
  if (categoryIds.length) {
    [rows] = await db.query(
      `
      SELECT COALESCE(SUM(ci.amount), 0) AS returned
      FROM credit_notes cn
      LEFT JOIN sales os ON os.id = cn.original_sale_id
      INNER JOIN credit_note_items ci ON ci.credit_note_id = cn.id
      INNER JOIN stock_items st ON st.id = ci.stock_item_id
      WHERE cn.status = 'ACTIVE'
        AND ${VC.active("CREDIT_NOTE", "cn.id")}
        AND ${CN_EMPLOYEE} = ?
        AND cn.credit_note_date >= ?
        AND cn.credit_note_date < DATE_ADD(?, INTERVAL 1 DAY)
        AND st.stock_category_id IN (?)
      `,
      [user_id, start_date, end_date, categoryIds]
    );
  } else {
    [rows] = await db.query(
      `
      SELECT COALESCE(SUM(cn.subtotal), 0) AS returned
      FROM credit_notes cn
      LEFT JOIN sales os ON os.id = cn.original_sale_id
      WHERE cn.status = 'ACTIVE'
        AND ${VC.active("CREDIT_NOTE", "cn.id")}
        AND ${CN_EMPLOYEE} = ?
        AND cn.credit_note_date >= ?
        AND cn.credit_note_date < DATE_ADD(?, INTERVAL 1 DAY)
      `,
      [user_id, start_date, end_date]
    );
  }
  return Number(rows[0].returned) || 0;
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// SALE target: { gross (sales), returns (credit notes), net = gross - returns }
// net can be below 0 in a period where returns are larger than sales (kept as is, so that the
// months always add up to the whole period)
const getSaleDetail = async (target) => {
  const categoryIds = target.category_ids
    ? String(target.category_ids).split(",").map(Number)
    : [];
  const gross = await getGrossSales(target, categoryIds);
  const returns = await getSaleReturns(target, categoryIds);
  return { gross, returns, net: round2(gross - returns) };
};

// ================= ACHIEVEMENT CALCULATION =================
// CHANGED (Dec 2026): SALE = sales - sales returns (credit notes); see getSaleDetail
const calculateAchievement = async (target) => {
  if (target.target_type === "SALE") {
    return (await getSaleDetail(target)).net;
  }
  return calculateOtherAchievement(target);
};

// sales (unchanged rule): subtotal (pre-tax), selected categories only
const getGrossSales = async (target, categoryIds) => {
  const { user_id, start_date, end_date } = target;
  let rows;

    if (categoryIds.length) {
      [rows] = await db.query(
        `
        SELECT COALESCE(SUM(si.amount), 0) AS achieved
        FROM sales s
        INNER JOIN sales_items si ON si.sale_id = s.id
        INNER JOIN stock_items st ON st.id = si.stock_item_id
        WHERE COALESCE(s.assign_employee_id, s.employee_under_id) = ?
          AND s.sales_date >= ?
          AND s.sales_date < DATE_ADD(?, INTERVAL 1 DAY)
          AND st.stock_category_id IN (?)
          AND ${VC.active("SALES", "s.id")}
        `,
        [user_id, start_date, end_date, categoryIds]
      );
    } else {
      [rows] = await db.query(
        `
        SELECT COALESCE(SUM(s.subtotal), 0) AS achieved
        FROM sales s
        WHERE COALESCE(s.assign_employee_id, s.employee_under_id) = ?
          AND s.sales_date >= ?
          AND s.sales_date < DATE_ADD(?, INTERVAL 1 DAY)
          AND ${VC.active("SALES", "s.id")}
        `,
        [user_id, start_date, end_date]
      );
    }

  return Number(rows[0].achieved);
};

// COLLECTION / NEW_DISTRIBUTOR (unchanged)
const calculateOtherAchievement = async (target) => {
  const { user_id, target_type, start_date, end_date } = target;

  // ---------- COLLECTION: receipts total ----------
 if (target_type === "COLLECTION") {
    const detail = await getCollectionAchievement(target);
    return detail.achieved;
  }

  // ---------- NEW_DISTRIBUTOR: new Sundry Debtors ledgers ----------
  // CHANGED (Dec 2026): counted for the employee the ledger was CREATED for, so a reassigned
  // ledger is not a new distributor for the employee who received it.
  if (target_type === "NEW_DISTRIBUTOR") {
    const owner = await newDistributorOwnerSql("l");
    const [rows] = await db.query(
      `
      SELECT COUNT(*) AS achieved
      FROM ledgers l
      INNER JOIN account_groups ag ON ag.id = l.group_id
      WHERE ag.group_name = 'Sundry Debtors'
        AND ${owner} = ?
        AND l.created_at >= ?
        AND l.created_at < DATE_ADD(?, INTERVAL 1 DAY)
      `,
      [user_id, start_date, end_date]
    );

    return Number(rows[0].achieved);
  }

  return 0;
};

const attachAchievement = async (row) => {
  let achieved;
  let extra = {};

  if (row.target_type === "COLLECTION") {
    const detail = await getCollectionAchievement(row);
    achieved = detail.achieved;
    extra = {
      collection_scope: detail.scope,
      collection_area_count: detail.areaCount,
      unmapped_amount: detail.unmapped
    };
  } else if (row.target_type === "SALE") {
    // NEW (Dec 2026): sales and returns shown separately; achieved = net
    const sale = await getSaleDetail(row);
    achieved = sale.net;
    extra = { sale_gross_amount: sale.gross, sale_return_amount: sale.returns };
  } else {
    achieved = await calculateAchievement(row);
  }

  const targetAmount = Number(row.target_amount);

  return {
    ...row,
    ...extra,
    achieved_amount: achieved,
    pending_amount: Math.max(targetAmount - achieved, 0),
    achievement_percent:
      targetAmount > 0
        ? Number(((achieved / targetAmount) * 100).toFixed(2))
        : 0
  };
};

// ================= CREATE =================
const createEmployeeTarget = async (
  connection,
  { user_id, role, target_type, duration_type, start_date, end_date, target_amount, created_by }
) => {
  const [result] = await connection.query(
    `
    INSERT INTO employee_targets
      (user_id, role, target_type, duration_type, start_date, end_date,
       target_amount, achieved_amount, pending_amount, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    [
      user_id, role, target_type, duration_type, start_date, end_date,
      target_amount, 0, target_amount, created_by
    ]
  );

  return result.insertId;
};

const insertTargetCategories = async (connection, employee_target_id, categories) => {
  if (!Array.isArray(categories) || categories.length === 0) return;

  const values = categories.map((category_id) => [employee_target_id, category_id]);

  await connection.query(
    `INSERT INTO employee_target_categories (employee_target_id, category_id) VALUES ?`,
    [values]
  );
};

// ================= GET ALL =================
const getEmployeeTargets = async ({
  page = 1, limit = 10, search = "",
  role = "", target_type = "", duration_type = ""
}) => {
  const pageNum = Math.max(Number(page) || 1, 1);
  const limitNum = Math.max(Number(limit) || 10, 1);
  const offset = (pageNum - 1) * limitNum;

  let whereClause = `WHERE 1=1`;
  const queryParams = [];

  if (search) {
    whereClause += `
      AND ( et.role LIKE ?
        OR et.target_type LIKE ?
        OR et.duration_type LIKE ?
        OR u.name LIKE ? ) `;
    queryParams.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
  }

  if (role) {
    whereClause += ` AND et.role = ?`;
    queryParams.push(role);
  }

  if (target_type) {
    whereClause += ` AND et.target_type = ?`;
    queryParams.push(target_type);
  }

  if (duration_type) {
    whereClause += ` AND et.duration_type = ?`;
    queryParams.push(duration_type);
  }

  const [countResult] = await db.query(
    `
    SELECT COUNT(DISTINCT et.id) AS total
    FROM employee_targets et
    LEFT JOIN users u ON et.user_id = u.id
    ${whereClause}
    `,
    queryParams
  );

  const total = countResult[0].total;

  const [rows] = await db.query(
    `
    SELECT ${TARGET_SELECT}
    FROM employee_targets et
    LEFT JOIN users u ON et.user_id = u.id
    LEFT JOIN employee_target_categories etc ON et.id = etc.employee_target_id
    ${whereClause}
    GROUP BY et.id
    ORDER BY et.id DESC
    LIMIT ? OFFSET ?
    `,
    [...queryParams, limitNum, offset]
  );

  const data = await Promise.all(rows.map(attachAchievement));

  return {
    total,
    page: pageNum,
    limit: limitNum,
    totalPages: Math.ceil(total / limitNum),
    data
  };
};

// ================= GET SINGLE =================
const getEmployeeTargetById = async (id) => {
  const [rows] = await db.query(
    `
    SELECT ${TARGET_SELECT}
    FROM employee_targets et
    LEFT JOIN users u ON et.user_id = u.id
    LEFT JOIN employee_target_categories etc ON et.id = etc.employee_target_id
    WHERE et.id = ?
    GROUP BY et.id
    `,
    [id]
  );

   if (!rows[0]) return null;

  const target = await attachAchievement(rows[0]);

  // the chosen areas, with names, so the edit screen can pre-fill
  if (target.target_type === "COLLECTION") {
    target.collection_areas = await getTargetAreasWithLabels(target.id);
  }

  return target;
};

// ================= UPDATE =================
// pending_amount is no longer reset here; achievement is calculated live.
const updateEmployeeTarget = async (connection, id, data) => {
  const { user_id, role, target_type, duration_type, start_date, end_date, target_amount } = data;

  const [result] = await connection.query(
    ` UPDATE employee_targets
    SET
      user_id = ?,
      role = ?,
      target_type = ?,
      duration_type = ?,
      start_date = ?,
      end_date = ?,
      target_amount = ?
    WHERE id = ?
    `,
    [user_id, role, target_type, duration_type, start_date, end_date, target_amount, id]
  );

  return result.affectedRows;
};

const deleteTargetCategories = async (connection, employee_target_id) => {
  await connection.query(
    `DELETE FROM employee_target_categories WHERE employee_target_id = ?`,
    [employee_target_id]
  );
};

const deleteEmployeeTarget = async (connection, id) => {
  await connection.query(`DELETE FROM employee_targets WHERE id = ?`, [id]);
};

// ================= TARGETS BY FILTERS (my targets / team targets) =================
// userIds = null  -> no restriction (admin)
// no date range   -> targets whose period includes today
const getTargetsByFilters = async ({
  userIds = null, userId, level, targetType, durationType, startDate, endDate,
  search, allPeriods = false
}) => {

  if (Array.isArray(userIds) && userIds.length === 0) return [];

  const where = [];
  const params = [];

  if (Array.isArray(userIds)) {
    where.push(`et.user_id IN (${userIds.map(() => "?").join(",")})`);
    params.push(...userIds);
  }

  if (userId) {
    where.push(`et.user_id = ?`);
    params.push(userId);
  }

  if (level) {
    where.push(`jr.level = ?`);
    params.push(level);
  }

  if (targetType) {
    where.push(`et.target_type = ?`);
    params.push(targetType);
  }

  if (durationType) {
    where.push(`et.duration_type = ?`);
    params.push(durationType);
  }

   if (search) {
    where.push(`u.name LIKE ?`);
    params.push(`%${search}%`);
  }

  if (allPeriods) {
    // no date restriction: past, current and future targets
  } else if (startDate && endDate) {
    // any target whose period overlaps the selected range
    where.push(`et.start_date <= ? AND et.end_date >= ?`);
    params.push(endDate, startDate);
  } else {
    // default: currently running targets
    where.push(`et.start_date <= CURDATE() AND et.end_date >= CURDATE()`);
  }

  const [rows] = await db.query(
    `
    SELECT
      et.id,
      et.user_id,
      u.name AS user_name,
      u.contact_no,
      jr.name AS role_name,
      jr.level,
      et.role,
      et.target_type,
      et.duration_type,
      DATE_FORMAT(et.start_date, '%Y-%m-%d') AS start_date,
      DATE_FORMAT(et.end_date, '%Y-%m-%d') AS end_date,
      et.target_amount,
      (
        SELECT GROUP_CONCAT(etc.category_id)
        FROM employee_target_categories etc
        WHERE etc.employee_target_id = et.id
      ) AS category_ids
    FROM employee_targets et
    INNER JOIN users u ON u.id = et.user_id
    LEFT JOIN job_roles jr ON jr.id = u.job_role_id
    WHERE ${where.join(" AND ")}
    ORDER BY jr.level, u.name, et.start_date DESC
    `,
    params
  );

  return Promise.all(rows.map(attachAchievement));
};

// ================= TARGET AREAS (collection targets) =================
const countActiveAreas = async (connection, employeeId) => {
  const [rows] = await connection.query(
    `SELECT COUNT(*) AS total
     FROM employee_collection_areas
     WHERE employee_id = ? AND is_active = 1`,
    [employeeId]
  );
  return Number(rows[0].total);
};

// only returns rows that belong to this employee AND are currently active
const getActiveAreasByIds = async (connection, employeeId, areaIds) => {
  const [rows] = await connection.query(
    `SELECT id, state_id, district_id, tehsil_id, village_id
     FROM employee_collection_areas
     WHERE employee_id = ? AND is_active = 1 AND id IN (?)`,
    [employeeId, areaIds]
  );
  return rows;
};

const insertTargetAreas = async (connection, employee_target_id, areaRows) => {
  if (!Array.isArray(areaRows) || areaRows.length === 0) return;

  const values = areaRows.map((a) => [
    employee_target_id, a.state_id, a.district_id, a.tehsil_id, a.village_id
  ]);

  await connection.query(
    `INSERT INTO employee_target_areas
       (employee_target_id, state_id, district_id, tehsil_id, village_id)
     VALUES ?`,
    [values]
  );
};

const deleteTargetAreas = async (connection, employee_target_id) => {
  await connection.query(
    `DELETE FROM employee_target_areas WHERE employee_target_id = ?`,
    [employee_target_id]
  );
};

const buildAreaLabel = (r) =>
  (r.village_id ? [r.tehsil_name, r.village_name]
    : r.tehsil_id ? [r.district_name, r.tehsil_name]
    : r.district_id ? [r.state_name, r.district_name]
    : [r.state_name])
    .filter(Boolean)
    .join(" / ");

// for the edit screen / detail view
// for the edit screen / detail view
const getTargetAreasWithLabels = async (targetId) => {
  const [rows] = await db.query(
    `
    SELECT a.id, a.state_id, a.district_id, a.tehsil_id, a.village_id,
           s.state_name,
           d.district_name_english AS district_name,
           t.tehsil_name,
           v.village_name,
           (
             SELECT ca.id
             FROM employee_targets et
             INNER JOIN employee_collection_areas ca ON ca.employee_id = et.user_id
             WHERE et.id = a.employee_target_id
               AND ca.is_active = 1
               AND ca.state_id    <=> a.state_id
               AND ca.district_id <=> a.district_id
               AND ca.tehsil_id   <=> a.tehsil_id
               AND ca.village_id  <=> a.village_id
             LIMIT 1
           ) AS assigned_area_id
    FROM employee_target_areas a
    LEFT JOIN geo_states s ON s.id = a.state_id
    LEFT JOIN geo_districts d ON d.id = a.district_id
    LEFT JOIN geo_tehsils t ON t.id = a.tehsil_id
    LEFT JOIN geo_villages v ON v.id = a.village_id
    WHERE a.employee_target_id = ?
    ORDER BY s.state_name, d.district_name_english, t.tehsil_name, v.village_name
    `,
    [targetId]
  );

  return rows.map((r) => ({ ...r, label: buildAreaLabel(r) }));
};

// ================= NEW (Target Management, Dec 2026): monthly plan + carry forward =================
// Adds fields to targets that already have their achievement (attachAchievement). Nothing that
// exists is changed: target_amount / achieved_amount / pending_amount keep their meaning.
//  multi-month (QUARTERLY / HALF_YEARLY / YEARLY): plan, current_month, carried_forward,
//    effective_target, effective_pending, period_state, status (+ months when withMonths)
//  MONTHLY: carried_forward from the employee's previous consecutive MONTHLY target of the
//    same type, effective_target, effective_pending, period_state, status
const CF = require("../utils/targetCarryForward");
const monthsModel = require("./empTargetMonths.model");

// today's date on the database server (same clock as CURDATE() in the queries above)
const getToday = async () => {
  const [[r]] = await db.query(`SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS d`);
  return String(r.d).slice(0, 10);
};

// achievement of a target for a part of its period (same rules as the whole period)
const achievementFor = (row, start_date, end_date) =>
  calculateAchievement({ ...row, start_date, end_date });

// earlier consecutive MONTHLY targets of the same employee and type, oldest first (max 12)
const getMonthlyChain = async (row) => {
  const [rows] = await db.query(
    `
    SELECT et.id, et.user_id, et.target_type, et.duration_type,
           DATE_FORMAT(et.start_date, '%Y-%m-%d') AS start_date,
           DATE_FORMAT(et.end_date, '%Y-%m-%d') AS end_date,
           et.target_amount,
           (SELECT GROUP_CONCAT(etc.category_id) FROM employee_target_categories etc
             WHERE etc.employee_target_id = et.id) AS category_ids
    FROM employee_targets et
    WHERE et.user_id = ? AND et.target_type = ? AND et.duration_type = 'MONTHLY'
      AND et.id <> ? AND et.end_date < ?
    ORDER BY et.end_date DESC, et.id DESC
    LIMIT 24
    `,
    [row.user_id, row.target_type, row.id, row.start_date]
  );
  const chain = [];
  let expectedEnd = CF.addDays(row.start_date, -1);
  for (const r of rows) {
    if (String(r.end_date).slice(0, 10) !== expectedEnd) {
      if (String(r.end_date).slice(0, 10) < expectedEnd) break;
      continue; // a second target ending the same day: the first one (latest id) is used
    }
    if (chain.length && chain[0].end_date === r.end_date) continue;
    chain.unshift(r);
    expectedEnd = CF.addDays(r.start_date, -1);
    if (chain.length >= 12) break;
  }
  for (const c of chain) c.achieved_amount = await calculateAchievement(c);
  return chain;
};

// month table of one multi-month target (row must have achieved_amount)
const buildMonths = async (row, overrides, today) => {
  const isCount = CF.isCountType(row.target_type);
  const slices = CF.buildSlices(row.start_date, row.end_date, row.duration_type);
  const plan = CF.buildPlan(slices, Number(row.target_amount), overrides, isCount);
  const achieved = new Map();
  const saleParts = new Map(); // NEW (Dec 2026): SALE month -> { gross, returns }
  await Promise.all(
    plan
      .filter((p) => CF.periodState(p.start_date, p.end_date, today) !== "UPCOMING")
      .map(async (p) => {
        if (row.target_type === "SALE") {
          const s = await getSaleDetail({ ...row, start_date: p.start_date, end_date: p.end_date });
          saleParts.set(p.month_no, s);
          achieved.set(p.month_no, s.net);
        } else {
          achieved.set(p.month_no, await achievementFor(row, p.start_date, p.end_date));
        }
      })
  );
  const computed = CF.computeMonths(plan, achieved, today, isCount);
  if (row.target_type === "SALE") {
    computed.months.forEach((m) => {
      const s = saleParts.get(m.month_no);
      m.sale_gross_amount = s ? s.gross : 0;
      m.sale_return_amount = s ? s.returns : 0;
    });
  }
  return computed;
};

// rows (with achievement) -> same rows + plan / carry fields
const attachPlans = async (rows, { withMonths = false, today } = {}) => {
  if (!rows || !rows.length) return rows || [];
  const day = today || (await getToday());
  const multi = rows.filter((r) => CF.isMultiMonth(r.duration_type));
  const overrides = await monthsModel.getOverrides(multi.map((r) => r.id));

  return Promise.all(rows.map(async (row) => {
    if (CF.isMultiMonth(row.duration_type)) {
      const computed = await buildMonths(row, overrides.get(Number(row.id)) || new Map(), day);
      const extra = CF.planSummary(computed, row.target_amount, Number(row.achieved_amount) || 0,
        day, row.start_date, row.end_date);
      return withMonths ? { ...row, ...extra, months: computed.months } : { ...row, ...extra };
    }
    const chain = await getMonthlyChain(row);
    const extra = CF.monthlySummary(row, CF.carryFromChain(chain, day), day);
    return withMonths
      ? { ...row, ...extra, previous_months: chain.map((c) => ({
          id: c.id, start_date: c.start_date, end_date: c.end_date,
          target_amount: Number(c.target_amount), achieved_amount: c.achieved_amount })) }
      : { ...row, ...extra };
  }));
};

// one target with its full month table (GET /employee-targets/:id/months)
const getTargetMonths = async (id) => {
  const target = await getEmployeeTargetById(id);
  if (!target) return null;
  const [withPlan] = await attachPlans([target], { withMonths: true });
  return withPlan;
};

// a target's own row, for checks before saving month edits
const getTargetCore = async (connection, id) => {
  const [rows] = await connection.query(
    `SELECT id, user_id, target_type, duration_type,
            DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date,
            DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date, target_amount
       FROM employee_targets WHERE id = ?`,
    [id]
  );
  return rows[0] || null;
};

// NEW: an identical target already exists (combined assignment: no double save)
const findSameTarget = async (connection, { user_id, target_type, duration_type, start_date }) => {
  const [rows] = await connection.query(
    `SELECT id FROM employee_targets
      WHERE user_id = ? AND target_type = ? AND duration_type = ? AND start_date = ?
      LIMIT 1`,
    [user_id, target_type, duration_type, start_date]
  );
  return rows[0] ? rows[0].id : null;
};

module.exports = { createEmployeeTarget, insertTargetCategories, getEmployeeTargets, 
  getEmployeeTargetById, updateEmployeeTarget, deleteTargetCategories, deleteEmployeeTarget,
  calculateAchievement, getTargetsByFilters, countActiveAreas, getActiveAreasByIds, insertTargetAreas, deleteTargetAreas,
  // NEW (Target Management, Dec 2026)
  getToday, attachPlans, getTargetMonths, getTargetCore, findSameTarget,
  getSaleDetail };
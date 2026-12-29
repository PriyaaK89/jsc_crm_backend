const db = require("../config/db");

exports.createVisit = async (data) => {
  const query = `INSERT INTO visits
    (user_id, customer_id, visit_type, customer_type, visit_purpose, visit_outcome,
     comment, reminder_date, reminder_time, reminder_reason, priority,
     image_path, shop_image_path, document_image_path, latitude, longitude, visit_start_time, visit_duration_seconds)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? , FROM_UNIXTIME(?), ?)`;

  const [result] = await db.query(query, data);
  return result.insertId;
};

exports.getVisits = async (filters) => {
  let baseQuery = ` FROM visits v LEFT JOIN customers c ON v.customer_id = c.id LEFT JOIN users u ON v.user_id = u.id WHERE 1=1`;

  const params = [];

  //  Filters

if (filters.user_id) {
  baseQuery += ` AND v.user_id = ?`;
  params.push(filters.user_id);
}

// Hierarchy filter for non-admin
if (filters.user_ids && filters.user_ids.length > 0) {
  baseQuery += ` AND v.user_id IN (${filters.user_ids.map(() => "?").join(",")})`;
  params.push(...filters.user_ids);
}

  if (filters.visit_type) {
    baseQuery += " AND v.visit_type = ?";
    params.push(filters.visit_type);}

  if (filters.district) {
    baseQuery += " AND c.district = ?";
    params.push(filters.district);
  }

  if (filters.from_date && filters.to_date) {
    baseQuery += " AND DATE(v.created_at) BETWEEN ? AND ?";
    params.push(filters.from_date, filters.to_date);
  }

  // NEW: verification filter (PENDING / VERIFIED / NOT_VERIFIED); without it every visit is listed
  if (["PENDING", "VERIFIED", "NOT_VERIFIED"].includes(String(filters.verification_status || "").toUpperCase())) {
    baseQuery += " AND v.verification_status = ?";
    params.push(String(filters.verification_status).toUpperCase());
  }

  //  SEARCH FILTER (MAIN PART)
  if (filters.search) {
    baseQuery += `
      AND (
        c.name LIKE ?
        OR u.name LIKE ?
        OR c.contact_number LIKE ?
        OR c.district LIKE ?
        OR v.comment LIKE ?
      )
    `;
    const searchValue = `%${filters.search}%`;
    params.push(searchValue, searchValue, searchValue, searchValue, searchValue);
  }

  //  Total count
  const [countResult] = await db.query(`SELECT COUNT(*) as total ${baseQuery}`, params );

  const total = countResult[0].total;

  //  Pagination
  const limit = Math.min(parseInt(filters.limit) || 10, 100); // CHANGED (Dec 2026): the CRM offers 100 per page
  const page = parseInt(filters.page) || 1;
  const offset = (page - 1) * limit;

  //  Data query
  const dataQuery = `
    SELECT 
      v.id,
      v.user_id,
      u.name as emp_name,
      v.visit_type,
      v.customer_type,
      v.visit_purpose,
        v.visit_outcome,
      v.comment,
    
      v.reminder_date,
      v.image_path,
      DATE_FORMAT(
  CONVERT_TZ(v.created_at, @@session.time_zone, '+05:30'),
  '%Y-%m-%dT%H:%i:%s+05:30'
) AS created_at,
v.visit_start_time,
v.visit_duration_seconds,
      v.latitude,
      v.longitude,
      v.verification_status,
      v.verification_remarks,
      v.verified_by,
      vb.name AS verified_by_name,
      DATE_FORMAT(v.verified_at, '%Y-%m-%d %H:%i:%s') AS verified_at,

      c.name AS customer_name,
      c.firm_name,
      c.firm_address,
      c.contact_number,
      c.address,
      c.area,
      c.district,
      c.pincode

    ${baseQuery.replace(" WHERE 1=1", " LEFT JOIN users vb ON vb.id = v.verified_by WHERE 1=1")}
    ORDER BY v.id DESC
    LIMIT ? OFFSET ?
  `;

  const [rows] = await db.query(dataQuery, [...params, limit, offset]);
  return { total, page, limit, totalPages: Math.ceil(total / limit), data: rows };

};

exports.getVisitReportSummary = async (filters) => {
  // Not Verified visits are left out of this report's counts
  let baseQuery = ` FROM visits v
    LEFT JOIN customers c ON v.customer_id = c.id
    LEFT JOIN users u ON v.user_id = u.id
    WHERE 1=1 AND v.verification_status <> 'NOT_VERIFIED' `;

  const params = [];

  // ========================= FILTERS =========================

  if (filters.user_id) {
    baseQuery += ` AND v.user_id = ?`;
    params.push(filters.user_id);
  }

  if (filters.visit_type) {
    baseQuery += ` AND v.visit_type = ?`;
    params.push(filters.visit_type);
  }

  if (filters.district) {
    baseQuery += ` AND c.district = ?`;
    params.push(filters.district);
  }

  if (filters.from_date && filters.to_date) {
    baseQuery += ` AND DATE(v.created_at) BETWEEN ? AND ?`;
    params.push(filters.from_date, filters.to_date);
  }

  // =========================
  // SEARCH FILTER
  // =========================

  if (filters.search) {
    baseQuery += `
      AND (
        u.name LIKE ?
        OR c.name LIKE ?
        OR c.firm_name LIKE ?
        OR c.contact_number LIKE ?
        OR c.district LIKE ?
        OR v.comment LIKE ?
        OR v.visit_purpose LIKE ?
      ) `;

    const searchValue = `%${filters.search}%`;

    params.push(
      searchValue,
      searchValue,
      searchValue,
      searchValue,
      searchValue,
      searchValue,
      searchValue
    );
  }

  const countQuery = `
    SELECT COUNT(*) as total
    FROM (
      SELECT  v.user_id, v.customer_id, v.visit_purpose
      ${baseQuery}
      GROUP BY  v.user_id, v.customer_id, v.visit_purpose
    ) x
  `;

  const [countResult] = await db.query(countQuery, params);

  const total = countResult[0].total;

  const limit = Math.min(parseInt(filters.limit) || 10, 100);
  const page = parseInt(filters.page) || 1;
  const offset = (page - 1) * limit;

  // =========================
  // MAIN QUERY
  // =========================

  const dataQuery = `
    SELECT
      MAX(v.id) AS id,
      v.user_id,
      MAX(u.name) AS employee_name,
      MAX(v.visit_type) AS visit_type,
      MAX(v.customer_type) AS customer_type,
      MAX(v.visit_purpose) AS visit_purpose,
      MAX(v.comment) AS comment,
      MAX(v.reminder_date) AS reminder_date,
      MAX(v.image_path) AS image_path,
      MAX(v.created_at) AS created_at,
      v.customer_id,
      MAX(c.name) AS customer_name,
      MAX(c.firm_name) AS firm_name,
      MAX(c.contact_number) AS contact_number,
      MAX(c.address) AS address,
      MAX(c.area) AS area,
      MAX(c.district) AS district,
      MAX(c.pincode) AS pincode,
      COUNT(v.id) AS number_of_visits

    ${baseQuery}

    GROUP BY
      v.user_id,
      v.customer_id,
      v.visit_purpose

    ORDER BY MAX(v.id) DESC

    LIMIT ? OFFSET ? `;

  const [rows] = await db.query( dataQuery, [...params, limit, offset] );

  return { total, page, limit, totalPages: Math.ceil(total / limit), data: rows, };
};

exports.getHierarchyVisitSummary = async (filters) => {
  const rangeJoinClause =
    filters.from_date && filters.to_date
      ? "AND DATE(v.created_at) BETWEEN ? AND ?"
      : "";

  let query = `
    SELECT u.id, u.name, u.contact_no, jr.name AS role_name,
      COUNT(v.id) AS total_visits

    FROM users u
    JOIN job_roles jr ON jr.id = u.job_role_id
    LEFT JOIN visits v ON v.user_id = u.id AND v.verification_status <> 'NOT_VERIFIED' ${rangeJoinClause}

    WHERE u.id IN ( ${filters.user_ids.map(() => "?").join(",")} )
  `;

  const params = [];

  // Range params (inside the JOIN) come first in the string, so they
  // must come first in params — same ordering rule as your original.
  if (filters.from_date && filters.to_date) {
    params.push(filters.from_date, filters.to_date);
  }
  params.push(...filters.user_ids);

  if (filters.level) {
    query += ` AND jr.level = ? `;
    params.push(filters.level);
  }

  if (filters.user_id) {
    query += ` AND u.id = ? `;
    params.push(filters.user_id);
  }

  query += ` GROUP BY
      u.id, u.name, u.contact_no, jr.name
    ORDER BY jr.level, u.name `;

  const [rows] = await db.query(query, params);
  return rows;
};

// exports.getUserVisitDetails = async (userId, fromDate, toDate) => {
//   let query = `
//     SELECT
//       v.id,  CONVERT_TZ(v.created_at, @@session.time_zone, '+05:30'),
//   '%Y-%m-%dT%H:%i:%s+05:30'
// ) AS created_at, v.visit_type, v.customer_type, v.visit_purpose, v.comment, v.reminder_date, v.image_path,
//       v.verification_status, v.verification_remarks,
//       u.id AS user_id, u.name AS employee_name, u.contact_no,
//       c.id AS customer_id, c.name AS customer_name, c.firm_name, c.contact_number, c.address, c.area, c.district, c.pincode
//     FROM visits v
//     LEFT JOIN users u ON u.id = v.user_id
//     LEFT JOIN customers c ON c.id = v.customer_id
//     WHERE v.user_id = ?
//   `;

//   const params = [userId];

//   if (fromDate && toDate) {
//     query += ` AND DATE(v.created_at) BETWEEN ? AND ?`;
//     params.push(fromDate, toDate);
//   }
//   query += ` ORDER BY v.created_at DESC`;
//   const [rows] = await db.query(query, params);
//   return rows;
// };


exports.getUserVisitDetails = async (userId, fromDate, toDate) => {
  let query = `
    SELECT
      v.id,
      DATE_FORMAT(
        CONVERT_TZ(
          v.created_at,
          @@session.time_zone,
          '+05:30'
        ),
        '%Y-%m-%dT%H:%i:%s+05:30'
      ) AS created_at,
      v.visit_type,
      v.customer_type,
      v.visit_purpose,
      v.comment,
      v.reminder_date,
      v.image_path,
      v.verification_status,
      v.verification_remarks,

      u.id AS user_id,
      u.name AS employee_name,
      u.contact_no,

      c.id AS customer_id,
      c.name AS customer_name,
      c.firm_name,
      c.contact_number,
      c.address,
      c.area,
      c.district,
      c.pincode

    FROM visits v
    LEFT JOIN users u ON u.id = v.user_id
    LEFT JOIN customers c ON c.id = v.customer_id

    WHERE v.user_id = ?
  `;

  const params = [userId];

  if (fromDate && toDate) {
    query += ` AND DATE(v.created_at) BETWEEN ? AND ?`;
    params.push(fromDate, toDate);
  }

  query += ` ORDER BY v.created_at DESC`;

  const [rows] = await db.query(query, params);

  return rows;
};


exports.getVisitWhatsappData = async (visitId) => {

  const [rows] = await db.query(
    `
    SELECT
      c.name AS customer_name,
      c.contact_number,

      u.name AS employee_name,

      v.visit_type,
      v.visit_purpose,

      DATE_FORMAT(v.created_at,'%d-%m-%Y') AS visit_date

    FROM visits v

    INNER JOIN customers c
      ON c.id = v.customer_id

    INNER JOIN users u
      ON u.id = v.user_id

    WHERE v.id = ?
    `,
    [visitId]
  );

  return rows[0];
};

exports.getMonthlySummary = async (userId, year, month) => {
  const [rows] = await db.query(
    `SELECT
      COUNT(*) AS total_visits,
      SUM(CASE WHEN visit_outcome = 'successful' THEN 1 ELSE 0 END) AS successful,
      SUM(CASE WHEN visit_outcome = 'follow_up_required' THEN 1 ELSE 0 END) AS follow_ups,
      SUM(CASE WHEN visit_outcome = 'order_received' THEN 1 ELSE 0 END) AS orders_from_visits,
      SUM(CASE WHEN customer_type = 'new' THEN 1 ELSE 0 END) AS new_customers
     FROM visits
     WHERE user_id = ? AND YEAR(created_at) = ? AND MONTH(created_at) = ?
       AND verification_status <> 'NOT_VERIFIED'`,
    [userId, year, month]
  );
  return rows[0];
};

exports.getVisitByIdForUser = async (visitId, userId) => {
  const [rows] = await db.query(
    `SELECT v.*, u.name AS employee_name, u.contact_no,
       c.name AS customer_name, c.firm_name, c.firm_address, c.contact_number,
       c.alt_contact_number, c.gst_number, c.address, c.area, c.town, c.state,
       c.district, c.pincode
     FROM visits v
     LEFT JOIN users u ON u.id = v.user_id
     LEFT JOIN customers c ON c.id = v.customer_id
     WHERE v.id = ? AND v.user_id = ?`,
    [visitId, userId]
  );
  return rows[0];
};

exports.getVisitByIdAdmin = async (visitId) => {
  const [rows] = await db.query(
    `SELECT v.*, u.name AS employee_name, u.contact_no,
       c.name AS customer_name, c.firm_name, c.firm_address, c.contact_number,
       c.alt_contact_number, c.gst_number, c.address, c.area, c.town, c.state,
       c.district, c.pincode
     FROM visits v
     LEFT JOIN users u ON u.id = v.user_id
     LEFT JOIN customers c ON c.id = v.customer_id
     WHERE v.id = ?`,
    [visitId]
  );
  return rows[0];
};

// A follow-up visit is a visit with visit_outcome = 'follow_up_required'.
// It is "completed" once the same employee submits any later visit
// for the same customer (nv = that next visit).
exports.getFollowUpVisits = async (filters) => {
  // Date comparisons use the IST date passed in by the controller
  const statusCase = `CASE
      WHEN nv.id IS NOT NULL THEN 'completed'
      WHEN v.reminder_date IS NULL THEN 'no_date'
      WHEN v.reminder_date < ? THEN 'overdue'
      WHEN v.reminder_date = ? THEN 'due_today'
      ELSE 'upcoming'
    END`;
  const statusParams = [filters.today, filters.today];

  let baseQuery = `
    FROM visits v
    LEFT JOIN customers c ON v.customer_id = c.id
    LEFT JOIN users u ON v.user_id = u.id
    LEFT JOIN visits nv ON nv.id = (
      SELECT MIN(x.id)
      FROM visits x
      WHERE x.user_id = v.user_id
        AND x.customer_id = v.customer_id
        AND x.id > v.id
        AND x.verification_status <> 'NOT_VERIFIED'
    )
    WHERE v.visit_outcome = 'follow_up_required'
  `;

  const params = [];

  if (filters.user_ids && filters.user_ids.length > 0) {
    baseQuery += ` AND v.user_id IN (${filters.user_ids.map(() => "?").join(",")})`;
    params.push(...filters.user_ids);
  }

  if (filters.user_id) {
    baseQuery += ` AND v.user_id = ?`;
    params.push(filters.user_id);
  }

  if (filters.visit_type) {
    baseQuery += ` AND v.visit_type = ?`;
    params.push(filters.visit_type);
  }

  if (filters.priority) {
    baseQuery += ` AND v.priority = ?`;
    params.push(filters.priority);
  }

  if (filters.district) {
    baseQuery += ` AND c.district = ?`;
    params.push(filters.district);
  }

  // Date range applies to the follow-up (reminder) date
  if (filters.from_date) {
    baseQuery += ` AND v.reminder_date >= ?`;
    params.push(filters.from_date);
  }

  if (filters.to_date) {
    baseQuery += ` AND v.reminder_date <= ?`;
    params.push(filters.to_date);
  }

  if (filters.search) {
    baseQuery += `
      AND (
        c.name LIKE ?
        OR c.firm_name LIKE ?
        OR c.contact_number LIKE ?
        OR c.district LIKE ?
        OR u.name LIKE ?
        OR v.comment LIKE ?
      )
    `;
    const searchValue = `%${filters.search}%`;
    params.push(searchValue, searchValue, searchValue, searchValue, searchValue, searchValue);
  }

  // Tab counts: run before the status filter so every tab keeps its count
  const [summaryRows] = await db.query(
    `SELECT s.follow_up_status, COUNT(*) AS total
     FROM (SELECT ${statusCase} AS follow_up_status ${baseQuery}) s
     GROUP BY s.follow_up_status`,
    [...statusParams, ...params]
  );

  const summary = { overdue: 0, due_today: 0, upcoming: 0, no_date: 0, completed: 0 };
  summaryRows.forEach((row) => {
    summary[row.follow_up_status] = Number(row.total);
  });

  const allTotal = Object.values(summary).reduce((sum, count) => sum + count, 0);
  const total = filters.status ? summary[filters.status] : allTotal;

  const dataParams = [...statusParams, ...params];
  if (filters.status) {
    baseQuery += ` AND ${statusCase} = ?`;
    dataParams.push(...statusParams, filters.status);
  }

  const limit = Math.min(parseInt(filters.limit) || 10, 100); // CHANGED (Dec 2026): the CRM offers 100 per page
  const page = Math.max(parseInt(filters.page) || 1, 1);
  const offset = (page - 1) * limit;

  // Completed: latest completion first. Others: nearest/oldest date first.
  const orderBy = filters.status === "completed"
    ? "nv.id DESC"
    : "v.reminder_date IS NULL, v.reminder_date ASC, v.reminder_time ASC, v.id ASC";

  const [rows] = await db.query(
    `SELECT
       v.id,
       v.user_id,
       u.name AS emp_name,
       v.customer_id,
       v.visit_type,
       v.customer_type,
       v.visit_purpose,
       v.visit_outcome,
       v.comment,
       DATE_FORMAT(v.reminder_date, '%Y-%m-%d') AS reminder_date,
       v.reminder_time,
       v.reminder_reason,
       v.priority,
       v.image_path,
       DATE_FORMAT(
         CONVERT_TZ(v.created_at, @@session.time_zone, '+05:30'),
         '%Y-%m-%dT%H:%i:%s+05:30'
       ) AS created_at,

       ${statusCase} AS follow_up_status,
       nv.id AS completed_by_visit_id,
       nv.visit_outcome AS completed_visit_outcome,
       DATE_FORMAT(
         CONVERT_TZ(nv.created_at, @@session.time_zone, '+05:30'),
         '%Y-%m-%dT%H:%i:%s+05:30'
       ) AS completed_at,

       c.name AS customer_name,
       c.firm_name,
       c.contact_number,
       c.address,
       c.area,
       c.district,
       c.pincode

     ${baseQuery}
     ORDER BY ${orderBy}
     LIMIT ? OFFSET ?`,
    [...dataParams, limit, offset]
  );

  return { total, page, limit, totalPages: Math.ceil(total / limit), summary, data: rows };
};


// exports.getHierarchyVisitSummary = async (filters) => {
//   const dateJoinClause = filters.date ? "AND DATE(v.created_at) = ?" : "";

//   let query = `
//     SELECT u.id, u.name, u.contact_no, jr.name AS role_name,
//       COUNT(v.id) AS total_visits

//     FROM users u
//     JOIN job_roles jr ON jr.id = u.job_role_id
//     LEFT JOIN visits v ON v.user_id = u.id ${dateJoinClause}

//     WHERE u.id IN ( ${filters.user_ids.map(() => "?").join(",")} )
//   `;

//   // Build params in the SAME left-to-right order the ?'s appear in the query:
//   // 1. date (inside the JOIN, appears before user_ids' WHERE clause in string,
//   //    but user_ids' ?'s come first in the string above — careful!)
//   const params = [];

//   // Re-order query so param order is unambiguous:
//   // date ? appears first (in JOIN), user_ids ?'s appear second (in WHERE)
//   if (filters.date) params.push(filters.date);
//   params.push(...filters.user_ids);

//   if (filters.level) {
//     query += ` AND jr.level = ? `;
//     params.push(filters.level);
//   }

//   if (filters.user_id) {
//     query += ` AND u.id = ? `;
//     params.push(filters.user_id);
//   }

//   query += ` GROUP BY
//       u.id, u.name, u.contact_no, jr.name
//     ORDER BY jr.level, u.name `;

//   const [rows] = await db.query(query, params);
//   return rows;
// };


// exports.getUserVisitDetails = async (userId, date) => {
//   let query = `
//     SELECT
//       v.id, v.created_at, v.visit_type, v.customer_type, v.visit_purpose, v.comment, v.reminder_date, v.image_path,
//       u.id AS user_id, u.name AS employee_name, u.contact_no,
//       c.id AS customer_id, c.name AS customer_name, c.firm_name, c.contact_number, c.address, c.area, c.district, c.pincode
//     FROM visits v
//     LEFT JOIN users u ON u.id = v.user_id
//     LEFT JOIN customers c ON c.id = v.customer_id
//     WHERE v.user_id = ?
//   `;

//   const params = [userId];

//   if (date) {
//     query += ` AND DATE(v.created_at) = ?`;
//     params.push(date);
//   }
//   query += ` ORDER BY v.created_at DESC`;
//   const [rows] = await db.query(query, params);
//   return rows;
// };

// exports.getUserVisitDetails = async (userId) => {
//   const [rows] = await db.query(
//     ` SELECT
//       v.id, v.created_at, v.visit_type, v.customer_type, v.visit_purpose, v.comment, v.reminder_date, v.image_path,
//       u.id AS user_id, u.name AS employee_name, u.contact_no,
//       c.id AS customer_id, c.name AS customer_name, c.firm_name, c.contact_number, c.address, c.area, c.district, c.pincode

//     FROM visits v

//     LEFT JOIN users u ON u.id = v.user_id
//     LEFT JOIN customers c ON c.id = v.customer_id
//     WHERE v.user_id = ?

//     ORDER BY v.created_at DESC
//     `,
//     [userId]
//   );

//   return rows;
// };

// ---------------------------------------------------------------------
// NEW: duplicate-visit checks (visit.controller createVisit). "Today" is the same
// calendar day the rest of the visit code uses (created_at on CURDATE()); uses the
// existing idx_visits_user_created / idx_visits_user_cust indexes.
// ---------------------------------------------------------------------
const TODAY_RANGE = "v.created_at >= CURDATE() AND v.created_at < DATE_ADD(CURDATE(), INTERVAL 1 DAY)";

exports.findTodayVisitForCustomer = async (userId, customerId) => {
  const [rows] = await db.query(
    `SELECT v.id, DATE_FORMAT(v.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
            COALESCE(NULLIF(c.firm_name, ''), c.name) AS party_name
     FROM visits v
     LEFT JOIN customers c ON c.id = v.customer_id
     WHERE v.user_id = ? AND v.customer_id = ? AND ${TODAY_RANGE}
     ORDER BY v.id ASC
     LIMIT 1`,
    [userId, customerId]
  );
  return rows[0] || null;
};

// distributor visits are stored against the customers row that mirrors the ledger
exports.findTodayVisitForDistributorLedger = async (userId, ledgerId) => {
  const [rows] = await db.query(
    `SELECT v.id, DATE_FORMAT(v.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
            COALESCE(NULLIF(c.firm_name, ''), c.name) AS party_name
     FROM visits v
     INNER JOIN customers c ON c.id = v.customer_id
     WHERE v.user_id = ? AND c.type = 'distributor' AND c.distributor_ledger_id = ? AND ${TODAY_RANGE}
     ORDER BY v.id ASC
     LIMIT 1`,
    [userId, ledgerId]
  );
  return rows[0] || null;
};

// every GPS point this employee submitted today (distance is worked out in JS)
exports.getTodayVisitPointsOfUser = async (userId) => {
  const [rows] = await db.query(
    `SELECT v.id, v.latitude, v.longitude, DATE_FORMAT(v.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
            COALESCE(NULLIF(c.firm_name, ''), c.name) AS party_name
     FROM visits v
     LEFT JOIN customers c ON c.id = v.customer_id
     WHERE v.user_id = ? AND ${TODAY_RANGE}
       AND v.latitude IS NOT NULL AND v.longitude IS NOT NULL`,
    [userId]
  );
  return rows;
};

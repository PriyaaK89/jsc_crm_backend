// NEW (careers) — job_openings queries. Public (website) queries and CRM queries are kept apart:
// the public ones return only live jobs (published, not deleted, deadline not passed) and only
// the fields a visitor may see.
const db = require("../../config/db");

// the one definition of "visible on the website / open for applications"
const LIVE_SQL = `j.status = 'PUBLISHED' AND j.is_deleted = 0
  AND (j.application_deadline IS NULL OR j.application_deadline >= CURDATE())`;

const PUBLIC_COLS = `j.id, j.title, j.job_type, j.location, j.vacancies, j.experience, j.skills,
  j.salary_range, j.application_deadline, j.published_at, d.name AS department`;

// ------------------------------------------------------------------ website
const listPublic = async () => {
  const [rows] = await db.query(
    `SELECT ${PUBLIC_COLS}
     FROM job_openings j
     LEFT JOIN department d ON d.id = j.department_id
     WHERE ${LIVE_SQL}
     ORDER BY j.published_at DESC, j.id DESC`,
  );
  return rows;
};

const getPublic = async (id) => {
  const [rows] = await db.query(
    `SELECT ${PUBLIC_COLS}, j.description, j.qualifications
     FROM job_openings j
     LEFT JOIN department d ON d.id = j.department_id
     WHERE j.id = ? AND ${LIVE_SQL}`,
    [id],
  );
  return rows[0] || null;
};

// on the apply transaction's connection: is the job open right now (locks the row)
const getLiveForApply = async (conn, id) => {
  const [rows] = await conn.query(
    `SELECT j.id, j.title FROM job_openings j WHERE j.id = ? AND ${LIVE_SQL} FOR UPDATE`,
    [id],
  );
  return rows[0] || null;
};

// ------------------------------------------------------------------ CRM
const departments = async () => {
  const [rows] = await db.query(`SELECT id, name FROM department WHERE is_active = 1 ORDER BY name`);
  return rows;
};

const departmentExists = async (id) => {
  const [rows] = await db.query(`SELECT id FROM department WHERE id = ?`, [id]);
  return rows.length > 0;
};

// every job (deleted ones too, marked) for the application filters
const options = async () => {
  const [rows] = await db.query(
    `SELECT id, title, status, is_deleted FROM job_openings ORDER BY is_deleted ASC, id DESC`,
  );
  return rows;
};

const CRM_COLS = `j.*, d.name AS department,
  cu.name AS created_by_name, uu.name AS updated_by_name,
  (SELECT COUNT(*) FROM job_applications a WHERE a.job_opening_id = j.id) AS applications_count,
  (SELECT COUNT(*) FROM job_applications a WHERE a.job_opening_id = j.id AND a.status = 'NEW') AS new_applications_count,
  CASE WHEN j.application_deadline IS NOT NULL AND j.application_deadline < CURDATE() THEN 1 ELSE 0 END AS is_expired`;

const CRM_FROM = `FROM job_openings j
  LEFT JOIN department d ON d.id = j.department_id
  LEFT JOIN users cu ON cu.id = j.created_by
  LEFT JOIN users uu ON uu.id = j.updated_by`;

const likeOf = (s) => `%${String(s).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

// status: DRAFT | PUBLISHED | CLOSED | LIVE | EXPIRED (expired = published, deadline passed)
const listCrm = async ({ status, search, departmentId, page = 1, limit = 20 } = {}) => {
  const where = ["j.is_deleted = 0"];
  const params = [];
  if (search) {
    where.push("(j.title LIKE ? OR j.location LIKE ?)");
    params.push(likeOf(search), likeOf(search));
  }
  if (departmentId) {
    where.push("j.department_id = ?");
    params.push(departmentId);
  }
  const base = where.join(" AND ");
  const statusSql = {
    DRAFT: "j.status = 'DRAFT'",
    PUBLISHED: "j.status = 'PUBLISHED'",
    CLOSED: "j.status = 'CLOSED'",
    LIVE: LIVE_SQL,
    EXPIRED: "j.status = 'PUBLISHED' AND j.application_deadline IS NOT NULL AND j.application_deadline < CURDATE()",
  };
  const filtered = status && statusSql[status] ? `${base} AND ${statusSql[status]}` : base;

  const lim = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const off = (Math.max(Number(page) || 1, 1) - 1) * lim;
  const [rows] = await db.query(
    `SELECT ${CRM_COLS} ${CRM_FROM} WHERE ${filtered} ORDER BY j.id DESC LIMIT ? OFFSET ?`,
    [...params, lim, off],
  );
  const [[t]] = await db.query(`SELECT COUNT(*) AS c FROM job_openings j WHERE ${filtered}`, params);
  const [countRows] = await db.query(
    `SELECT
       SUM(CASE WHEN j.status = 'DRAFT' THEN 1 ELSE 0 END) AS draft,
       SUM(CASE WHEN j.status = 'PUBLISHED' THEN 1 ELSE 0 END) AS published,
       SUM(CASE WHEN j.status = 'CLOSED' THEN 1 ELSE 0 END) AS closed,
       SUM(CASE WHEN ${LIVE_SQL} THEN 1 ELSE 0 END) AS live,
       SUM(CASE WHEN j.status = 'PUBLISHED' AND j.application_deadline IS NOT NULL AND j.application_deadline < CURDATE() THEN 1 ELSE 0 END) AS expired,
       COUNT(*) AS total
     FROM job_openings j WHERE ${base}`,
    params,
  );
  const c = countRows[0] || {};
  const n = (v) => Number(v) || 0;
  return {
    rows,
    total: n(t.c),
    counts: {
      DRAFT: n(c.draft),
      PUBLISHED: n(c.published),
      CLOSED: n(c.closed),
      LIVE: n(c.live),
      EXPIRED: n(c.expired),
      ALL: n(c.total),
    },
  };
};

const getCrm = async (id, { includeDeleted = false } = {}) => {
  const [rows] = await db.query(
    `SELECT ${CRM_COLS} ${CRM_FROM} WHERE j.id = ?${includeDeleted ? "" : " AND j.is_deleted = 0"}`,
    [id],
  );
  return rows[0] || null;
};

const FIELDS = [
  "title", "department_id", "job_type", "location", "vacancies", "description",
  "qualifications", "experience", "skills", "salary_range", "application_deadline",
];

const insert = async (v, status, userId) => {
  const cols = [...FIELDS, "status", "published_at", "created_by", "updated_by"];
  const vals = [...FIELDS.map((f) => v[f]), status, null, userId, userId];
  const [r] = await db.query(
    `INSERT INTO job_openings (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
    vals,
  );
  if (status === "PUBLISHED") {
    await db.query(`UPDATE job_openings SET published_at = NOW() WHERE id = ?`, [r.insertId]);
  }
  return r.insertId;
};

const update = async (id, v, userId) => {
  const [r] = await db.query(
    `UPDATE job_openings SET ${FIELDS.map((f) => `${f} = ?`).join(", ")}, updated_by = ?
     WHERE id = ? AND is_deleted = 0`,
    [...FIELDS.map((f) => v[f]), userId, id],
  );
  return r.affectedRows > 0;
};

const setStatus = async (id, status, userId) => {
  const extra = status === "PUBLISHED"
    ? ", published_at = NOW(), closed_at = NULL"
    : status === "CLOSED"
      ? ", closed_at = NOW()"
      : "";
  const [r] = await db.query(
    `UPDATE job_openings SET status = ?, updated_by = ?${extra} WHERE id = ? AND is_deleted = 0`,
    [status, userId, id],
  );
  return r.affectedRows > 0;
};

const countApplications = async (conn, id) => {
  const [[r]] = await conn.query(`SELECT COUNT(*) AS c FROM job_applications WHERE job_opening_id = ?`, [id]);
  return Number(r.c) || 0;
};

// soft delete: hidden everywhere, applications kept (status CLOSED so it can never go live)
const softDelete = async (conn, id, userId) => {
  const [r] = await conn.query(
    `UPDATE job_openings
     SET is_deleted = 1, status = 'CLOSED', closed_at = COALESCE(closed_at, NOW()), updated_by = ?
     WHERE id = ? AND is_deleted = 0`,
    [userId, id],
  );
  return r.affectedRows > 0;
};

// hard delete: only a job that has no application (the foreign key also refuses otherwise)
const hardDelete = async (conn, id) => {
  const [r] = await conn.query(
    `DELETE FROM job_openings
     WHERE id = ? AND NOT EXISTS (SELECT 1 FROM job_applications a WHERE a.job_opening_id = ?)`,
    [id, id],
  );
  return r.affectedRows > 0;
};

module.exports = {
  LIVE_SQL,
  listPublic,
  getPublic,
  getLiveForApply,
  departments,
  departmentExists,
  options,
  listCrm,
  getCrm,
  insert,
  update,
  setStatus,
  countApplications,
  softDelete,
  hardDelete,
};

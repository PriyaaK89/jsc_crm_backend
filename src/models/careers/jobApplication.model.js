// NEW (careers) — job_applications and job_application_history queries.
// resume_path (the MinIO key) is selected only by getResumeInfo(), which only the resume
// stream endpoint uses; list and detail queries never return it.
//
// Times: every DB connection runs with time_zone = '+05:30' (config/db.js), so NOW() and
// CURRENT_TIMESTAMP already store IST. Columns are read and filtered as they are — no
// UTC <-> IST conversion here.
const db = require("../../config/db");
const F = require("../../services/careers/careerFormFields");

const likeOf = (s) => `%${String(s).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

// ------------------------------------------------------------------ apply (on the transaction connection)
const findByKey = async (conn, key) => {
  const [rows] = await conn.query(
    `SELECT id, job_opening_id, email, created_at FROM job_applications WHERE submission_key = ?`, [key],
  );
  return rows[0] || null;
};

// same email for the same job (or both general) within `days` days
const findRecentDuplicate = async (conn, { jobId, email, days }) => {
  const [rows] = await conn.query(
    `SELECT id, created_at FROM job_applications
     WHERE email = ?
       AND (job_opening_id = ? OR (job_opening_id IS NULL AND ? IS NULL))
       AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
     ORDER BY id DESC LIMIT 1`,
    [email, jobId, jobId, days],
  );
  return rows[0] || null;
};

const insert = async (conn, v) => {
  const cols = [
    "job_opening_id", "full_name", "phone", "email", "resume_path", "resume_name", "resume_mime",
    "resume_size", "status", "submission_key", "source", "ip_address", "user_agent",
    ...F.COLUMNS,
  ];
  const [r] = await conn.query(
    `INSERT INTO job_applications (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
    cols.map((c) => (v[c] === undefined ? null : v[c])),
  );
  return r.insertId;
};

const addHistory = async (conn, { applicationId, fromStatus, toStatus, remarks, changedBy }) => {
  await conn.query(
    `INSERT INTO job_application_history (application_id, from_status, to_status, remarks, changed_by)
     VALUES (?, ?, ?, ?, ?)`,
    [applicationId, fromStatus || null, toStatus, remarks || null, changedBy || null],
  );
};

// ------------------------------------------------------------------ CRM
const LIST_COLS = `a.id, a.job_opening_id, a.full_name, a.phone, a.email, a.resume_name, a.resume_mime,
  a.resume_size, a.status, a.remarks, a.source,
  a.status_updated_at,
  a.created_at,
  a.updated_at,
  j.title AS job_title, j.is_deleted AS job_is_deleted, su.name AS status_updated_by_name,
  ${F.COLUMNS.map((c) => `a.${c}`).join(", ")}`;

const LIST_FROM = `FROM job_applications a
  LEFT JOIN job_openings j ON j.id = a.job_opening_id
  LEFT JOIN users su ON su.id = a.status_updated_by`;

const nextDay = (ymd) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return `${d.toISOString().slice(0, 10)} 00:00:00`;
};

// filters: jobId | general, status, search (name / email / phone), from / to (applied date, IST)
const list = async ({ jobId, general, status, search, from, to, page = 1, limit = 20 } = {}) => {
  const where = ["1 = 1"];
  const params = [];
  if (general) where.push("a.job_opening_id IS NULL");
  else if (jobId) {
    where.push("a.job_opening_id = ?");
    params.push(jobId);
  }
  if (search) {
    where.push("(a.full_name LIKE ? OR a.email LIKE ? OR a.phone LIKE ?)");
    params.push(likeOf(search), likeOf(search), likeOf(search));
  }

  if (from) {
    where.push("a.created_at >= ?");
    params.push(`${from} 00:00:00`);
  }
  if (to) {
    where.push("a.created_at < ?");
    params.push(nextDay(to));
  }
  const base = where.join(" AND ");
  const filtered = status ? `${base} AND a.status = ?` : base;
  const fParams = status ? [...params, status] : params;

  const lim = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const off = (Math.max(Number(page) || 1, 1) - 1) * lim;
  const [rows] = await db.query(
    `SELECT ${LIST_COLS} ${LIST_FROM} WHERE ${filtered} ORDER BY a.id DESC LIMIT ? OFFSET ?`,
    [...fParams, lim, off],
  );
  const [[t]] = await db.query(`SELECT COUNT(*) AS c FROM job_applications a WHERE ${filtered}`, fParams);
  const [countRows] = await db.query(
    `SELECT a.status, COUNT(*) AS c FROM job_applications a WHERE ${base} GROUP BY a.status`,
    params,
  );
  return { rows, total: Number(t.c) || 0, countRows };
};

const get = async (id) => {
  const [rows] = await db.query(
    `SELECT ${LIST_COLS}, j.status AS job_status, j.location AS job_location, j.application_deadline AS job_deadline
     ${LIST_FROM} WHERE a.id = ?`,
    [id],
  );
  return rows[0] || null;
};

const history = async (id) => {
  const [rows] = await db.query(
    `SELECT h.id, h.from_status, h.to_status, h.remarks, h.changed_by,
            h.created_at, u.name AS changed_by_name
     FROM job_application_history h
     LEFT JOIN users u ON u.id = h.changed_by
     WHERE h.application_id = ?
     ORDER BY h.id ASC`,
    [id],
  );
  return rows;
};

const getForUpdate = async (conn, id) => {
  const [rows] = await conn.query(`SELECT id, status, remarks FROM job_applications WHERE id = ? FOR UPDATE`, [id]);
  return rows[0] || null;
};

const updateStatus = async (conn, id, { status, remarks, userId }) => {
  await conn.query(
    `UPDATE job_applications
     SET status = ?, remarks = ?, status_updated_by = ?, status_updated_at = NOW()
     WHERE id = ?`,
    [status, remarks, userId, id],
  );
};

// only for the resume stream endpoint
const getResumeInfo = async (id) => {
  const [rows] = await db.query(
    `SELECT id, resume_path, resume_name, resume_mime, resume_size FROM job_applications WHERE id = ?`,
    [id],
  );
  return rows[0] || null;
};

module.exports = {
  findByKey,
  findRecentDuplicate,
  insert,
  addHistory,
  list,
  get,
  history,
  getForUpdate,
  updateStatus,
  getResumeInfo,
};
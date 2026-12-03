// NEW (careers) — job openings.
//   Website (no login):  GET /public/careers/jobs, GET /public/careers/jobs/:id  -> live jobs only
//   CRM (login + permission, see routes/careers/careers.routes.js):
//     meta, list, detail                      VIEW_JOB_OPENINGS / MANAGE_JOB_OPENINGS / DELETE_JOB_OPENINGS
//     create, edit, publish / close / draft   MANAGE_JOB_OPENINGS
//     delete                                  DELETE_JOB_OPENINGS (soft when it has applications)
// Admin / Super Admin pass every permission check (existing middleware).
const db = require("../../config/db");
const J = require("../../models/careers/jobOpening.model");
const R = require("../../services/careers/careerRules");

const { CareerError, JOB_STATUS, JOB_STATUS_LABEL, JOB_TYPES, APP_STATUS_LABEL, PERM, ok, wrap, fieldErrors } = R;

const today = async () => {
  const [[r]] = await db.query(`SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS d`);
  return r.d;
};

const skillsList = (s) =>
  String(s || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

// ------------------------------------------------------------------ shapes
const toPublic = (r, withDetails = false) => ({
  id: Number(r.id),
  title: r.title,
  department: r.department || null,
  job_type: r.job_type,
  job_type_label: JOB_TYPES[r.job_type] || r.job_type,
  location: r.location,
  vacancies: Number(r.vacancies) || 1,
  experience: r.experience || null,
  skills: skillsList(r.skills),
  salary_range: r.salary_range || null,
  application_deadline: R.ymd(r.application_deadline),
  published_at: r.published_at || null,
  ...(withDetails ? { description: r.description, qualifications: r.qualifications || null } : {}),
});

const toCrm = (r) => ({
  id: Number(r.id),
  title: r.title,
  department_id: r.department_id === null || r.department_id === undefined ? null : Number(r.department_id),
  department: r.department || null,
  job_type: r.job_type,
  job_type_label: JOB_TYPES[r.job_type] || r.job_type,
  location: r.location,
  vacancies: Number(r.vacancies) || 1,
  description: r.description,
  qualifications: r.qualifications || null,
  experience: r.experience || null,
  skills: r.skills || null,
  salary_range: r.salary_range || null,
  application_deadline: R.ymd(r.application_deadline),
  status: r.status,
  status_label: JOB_STATUS_LABEL[r.status] || r.status,
  is_expired: Number(r.is_expired) === 1,
  // what the website shows right now
  is_live: r.status === JOB_STATUS.PUBLISHED && Number(r.is_expired) !== 1 && Number(r.is_deleted) !== 1,
  published_at: r.published_at || null,
  closed_at: r.closed_at || null,
  applications_count: Number(r.applications_count) || 0,
  new_applications_count: Number(r.new_applications_count) || 0,
  created_by_name: r.created_by_name || null,
  updated_by_name: r.updated_by_name || null,
  created_at: r.created_at,
  updated_at: r.updated_at,
});

const loadJob = async (req) => {
  const id = R.idOf(req.params.id, "job");
  const job = await J.getCrm(id);
  if (!job) throw new CareerError(404, "Job opening not found");
  return job;
};

const checkDepartment = async (values) => {
  if (values.department_id !== null && !(await J.departmentExists(values.department_id))) {
    fieldErrors({ department_id: "Select a valid department" });
  }
};

const checkPublishable = (deadline, todayYmd) => {
  if (deadline && deadline < todayYmd) {
    throw new CareerError(
      400,
      "The application deadline has passed. Set a deadline of today or later before publishing.",
      "DEADLINE_PASSED",
      { errors: { application_deadline: "Deadline is in the past" } },
    );
  }
};

// ================================================================== website
exports.publicList = wrap(async (req, res) => {
  const rows = await J.listPublic();
  res.set("Cache-Control", "no-store");
  return ok(res, { items: rows.map((r) => toPublic(r)) });
});

exports.publicDetail = wrap(async (req, res) => {
  const id = R.idOf(req.params.id, "job");
  const row = await J.getPublic(id);
  if (!row) throw new CareerError(404, "This job opening is no longer available", "JOB_NOT_AVAILABLE");
  res.set("Cache-Control", "no-store");
  return ok(res, toPublic(row, true));
});

// ================================================================== CRM
// GET /careers/meta -> lists for the forms and filters + what the caller may do
exports.meta = wrap(async (req, res) => {
  const codes = (req.access && req.access.codes) || new Set();
  const isAdmin = !!(req.access && req.access.isAdmin);
  const has = (c) => isAdmin || codes.has(c);
  const [departments, jobs] = await Promise.all([J.departments(), J.options()]);
  return ok(res, {
    departments: departments.map((d) => ({ id: Number(d.id), name: d.name })),
    job_types: Object.entries(JOB_TYPES).map(([value, label]) => ({ value, label })),
    job_statuses: Object.entries(JOB_STATUS_LABEL).map(([value, label]) => ({ value, label })),
    application_statuses: Object.entries(APP_STATUS_LABEL).map(([value, label]) => ({ value, label })),
    jobs: jobs.map((j) => ({
      id: Number(j.id),
      title: j.title,
      status: j.status,
      is_deleted: Number(j.is_deleted) === 1,
    })),
    general_label: R.GENERAL_LABEL,
    permissions: {
      view_jobs: has(PERM.VIEW_JOBS) || has(PERM.MANAGE_JOBS) || has(PERM.DELETE_JOBS),
      manage_jobs: has(PERM.MANAGE_JOBS),
      delete_jobs: has(PERM.DELETE_JOBS),
      view_applications: has(PERM.VIEW_APPS),
      manage_applications: has(PERM.MANAGE_APPS),
    },
  });
});

// GET /careers/jobs?status=&search=&department_id=&page=&limit=
exports.list = wrap(async (req, res) => {
  const q = req.query || {};
  const status = R.clean(q.status).toUpperCase();
  const deptRaw = R.clean(q.department_id);
  const page = Math.max(Number(q.page) || 1, 1);
  const limit = Math.min(Math.max(Number(q.limit) || 20, 1), 100);
  const out = await J.listCrm({
    status: ["DRAFT", "PUBLISHED", "CLOSED", "LIVE", "EXPIRED"].includes(status) ? status : undefined,
    search: R.clean(q.search).slice(0, 100) || undefined,
    departmentId: deptRaw ? R.idOf(deptRaw, "department") : undefined,
    page,
    limit,
  });
  return ok(res, {
    items: out.rows.map(toCrm),
    counts: out.counts,
    pagination: { page, limit, total: out.total, total_pages: Math.max(Math.ceil(out.total / limit), 1) },
  });
});

exports.detail = wrap(async (req, res) => ok(res, toCrm(await loadJob(req))));

// POST /careers/jobs  body: job fields + optional status DRAFT | PUBLISHED
exports.create = wrap(async (req, res) => {
  const { values, errors } = R.validateJob(req.body || {});
  fieldErrors(errors);
  await checkDepartment(values);
  const wanted = R.clean((req.body || {}).status).toUpperCase() || JOB_STATUS.DRAFT;
  if (![JOB_STATUS.DRAFT, JOB_STATUS.PUBLISHED].includes(wanted)) {
    throw new CareerError(400, "A new job can be saved as Draft or Published");
  }
  if (wanted === JOB_STATUS.PUBLISHED) checkPublishable(values.application_deadline, await today());
  const id = await J.insert(values, wanted, req.user.id);
  const job = await J.getCrm(id);
  return ok(res, toCrm(job), wanted === JOB_STATUS.PUBLISHED ? "Job published" : "Job saved as draft", 201);
});

// PUT /careers/jobs/:id
exports.update = wrap(async (req, res) => {
  const job = await loadJob(req);
  const { values, errors } = R.validateJob(req.body || {});
  fieldErrors(errors);
  await checkDepartment(values);
  if (job.status === JOB_STATUS.PUBLISHED) {
    const t = await today();
    if (values.application_deadline && values.application_deadline < t) {
      throw new CareerError(
        400,
        "A published job cannot have a deadline in the past. Close the job instead, or choose a later date.",
        "DEADLINE_PASSED",
        { errors: { application_deadline: "Deadline is in the past" } },
      );
    }
  }
  await J.update(Number(job.id), values, req.user.id);
  return ok(res, toCrm(await J.getCrm(Number(job.id))), "Job updated");
});

// PATCH /careers/jobs/:id/status  body: { status: PUBLISHED | CLOSED | DRAFT }
exports.setStatus = wrap(async (req, res) => {
  const job = await loadJob(req);
  const status = R.clean((req.body || {}).status).toUpperCase();
  if (!JOB_STATUS[status]) throw new CareerError(400, "Select a valid status");
  if (status === job.status) throw new CareerError(400, `The job is already ${JOB_STATUS_LABEL[status].toLowerCase()}`);
  if (status === JOB_STATUS.PUBLISHED) checkPublishable(R.ymd(job.application_deadline), await today());
  await J.setStatus(Number(job.id), status, req.user.id);
  const message = {
    PUBLISHED: "Job published. It is now visible on the website.",
    CLOSED: "Job closed. It no longer accepts applications.",
    DRAFT: "Job moved to draft. It is hidden from the website.",
  }[status];
  return ok(res, toCrm(await J.getCrm(Number(job.id))), message);
});

// DELETE /careers/jobs/:id -> hard delete without applications, soft delete with
exports.remove = wrap(async (req, res) => {
  const job = await loadJob(req);
  const id = Number(job.id);
  const conn = await db.getConnection();
  let mode = null;
  try {
    await conn.beginTransaction();
    const count = await J.countApplications(conn, id);
    if (count === 0 && (await J.hardDelete(conn, id))) mode = "HARD";
    else if (await J.softDelete(conn, id, req.user.id)) mode = "SOFT";
    await conn.commit();
  } catch (e) {
    try {
      await conn.rollback();
    } catch (_) {
      /* ignore */
    }
    throw e;
  } finally {
    conn.release();
  }
  if (!mode) throw new CareerError(404, "Job opening not found");
  return ok(
    res,
    { id, delete_mode: mode },
    mode === "HARD"
      ? "Job deleted"
      : "Job removed. It had applications, so they are kept and the job is hidden everywhere.",
  );
});

exports._test = { toPublic, toCrm };

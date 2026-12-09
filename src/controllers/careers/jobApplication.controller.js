// NEW (careers) — candidate applications.
//   Website (no login):  POST /public/careers/apply  (multipart: job_id?, full_name, phone, email,
//                        submission_key, applicant_type (general only), extra fields, resume)  - job_id empty = General Application
//   CRM (login + permission):
//     list, detail, resume preview / download   VIEW_JOB_APPLICATIONS
//     status change (+ remarks, history)        MANAGE_JOB_APPLICATIONS
//
// Apply order (nothing is half-saved):
//   1. validate the fields and the resume (type, size, file content)
//   2. job must be live (published, not deleted, deadline not passed); general needs no job
//   3. same submission_key again -> the first result is returned (double click / retry)
//   4. same email for the same job (or general) in the last 30 days -> refused
//   5. resume uploaded to MinIO (hr/careers/resumes/, only if the bucket is private for it)
//   6. one transaction: job re-checked, duplicates re-checked, application + first history row
//      + bell notifications saved together. Any failure rolls back and removes the uploaded file.
// No response ever contains the bucket, the object key or a link to the file.
const crypto = require("crypto");
const db = require("../../config/db");
const A = require("../../models/careers/jobApplication.model");
const J = require("../../models/careers/jobOpening.model");
const R = require("../../services/careers/careerRules");
const F = require("../../services/careers/careerFormFields");
const storage = require("../../services/careers/resumeStorage");
const { notifyNewApplication } = require("../../services/careers/careerNotify");
const { sendApplicationStatusMail } = require("../../utils/mail.util");
const D = require("../../services/careers/interviewDocuments");

const { CareerError, APP_STATUS, APP_STATUS_LABEL, GENERAL_LABEL, DUPLICATE_DAYS, ok, wrap, fieldErrors } = R;

const referenceOf = (id) => `JSC-CAR-${String(id).padStart(6, "0")}`;

const DUPLICATE_MESSAGE = (general) =>
  general
    ? `You have already sent a general application with this email in the last ${DUPLICATE_DAYS} days. We will contact you if a suitable role opens.`
    : `You have already applied for this job with this email in the last ${DUPLICATE_DAYS} days. Our HR team will contact you.`;

const lockName = (email, jobId) =>
  `jsc_career_${crypto.createHash("sha1").update(`${email}|${jobId || "general"}`).digest("hex")}`;

// ================================================================== website
exports.apply = wrap(async (req, res) => {
  const { values, errors } = R.validateApplication(req.body || {});
  fieldErrors(errors);
  const file = R.checkResume(req.file);
  const general = values.job_opening_id === null;

  // 2. the job must be open
  let jobTitle = null;
  let job = null;
  if (!general) {
    job = await J.getPublic(values.job_opening_id);
    if (!job) {
      throw new CareerError(410, "This job is no longer accepting applications.", "JOB_NOT_AVAILABLE");
    }
    jobTitle = job.title;
  }

  // extra fields: which form applies is decided from the job's department
  const extra = F.validateExtra(req.body || {}, F.profileFor(job, (req.body || {}).applicant_type));
  fieldErrors(extra.errors);

  // 3. the same form submitted again
  const already = await A.findByKey(db, values.submission_key);
  if (already) {
    if (String(already.email).toLowerCase() !== values.email) {
      throw new CareerError(409, "Please reload the page and submit the form again.", "SUBMISSION_KEY_USED");
    }
    return ok(res, { reference: referenceOf(already.id), duplicate_submit: true }, "Your application has been received.");
  }

  // 4. duplicate within 30 days (checked again inside the transaction)
  if (await A.findRecentDuplicate(db, { jobId: values.job_opening_id, email: values.email, days: DUPLICATE_DAYS })) {
    throw new CareerError(409, DUPLICATE_MESSAGE(general), "DUPLICATE_APPLICATION");
  }

  // 5. resume to MinIO
  let key;
  try {
    key = await storage.upload(req.file.buffer, file.ext, file.mime);
  } catch (e) {
    if (e instanceof storage.StorageNotPrivateError) {
      throw new CareerError(503, "Applications cannot be received right now. Please try again later.", "STORAGE_UNAVAILABLE");
    }
    console.error("[careers] resume upload failed:", e && e.message);
    throw new CareerError(503, "Your resume could not be uploaded. Please try again.", "UPLOAD_FAILED");
  }

  // 6. save everything together
  const conn = await db.getConnection();
  const lock = lockName(values.email, values.job_opening_id);
  let locked = false;
  let saved = null;
  try {
    const [[l]] = await conn.query(`SELECT GET_LOCK(?, 10) AS l`, [lock]);
    locked = Number(l && l.l) === 1;
    if (!locked) throw new CareerError(503, "We are busy right now. Please try again in a moment.", "BUSY");

    await conn.beginTransaction();
    if (!general) {
      const live = await J.getLiveForApply(conn, values.job_opening_id);
      if (!live) throw new CareerError(410, "This job is no longer accepting applications.", "JOB_NOT_AVAILABLE");
      jobTitle = live.title;
    }
    const again = await A.findByKey(conn, values.submission_key);
    if (again) {
      saved = { id: Number(again.id), duplicateSubmit: true };
    } else {
      if (await A.findRecentDuplicate(conn, { jobId: values.job_opening_id, email: values.email, days: DUPLICATE_DAYS })) {
        throw new CareerError(409, DUPLICATE_MESSAGE(general), "DUPLICATE_APPLICATION");
      }
      const id = await A.insert(conn, {
        ...extra.values,
        job_opening_id: values.job_opening_id,
        full_name: values.full_name,
        phone: values.phone,
        email: values.email,
        resume_path: key,
        resume_name: file.name,
        resume_mime: file.mime,
        resume_size: file.size,
        status: APP_STATUS.NEW,
        submission_key: values.submission_key,
        source: "WEBSITE",
        ip_address: R.clientIp(req) || null,
        user_agent: String((req.headers && req.headers["user-agent"]) || "").slice(0, 255) || null,
      });
      await A.addHistory(conn, {
        applicationId: id,
        fromStatus: null,
        toStatus: APP_STATUS.NEW,
        remarks: "Submitted from the website",
        changedBy: null,
      });
      await notifyNewApplication(conn, { applicationId: id, candidateName: values.full_name, jobTitle });
      saved = { id, duplicateSubmit: false };
    }
    await conn.commit();
  } catch (e) {
    try {
      await conn.rollback();
    } catch (_) {
      /* ignore */
    }
    await storage.remove(key);
    if (e && e.code === "ER_DUP_ENTRY") {
      // the same submission_key won a race: answer with the saved one
      const first = await A.findByKey(db, values.submission_key);
      if (first) return ok(res, { reference: referenceOf(first.id), duplicate_submit: true }, "Your application has been received.");
    }
    throw e;
  } finally {
    if (locked) {
      try {
        await conn.query(`SELECT RELEASE_LOCK(?)`, [lock]);
      } catch (_) {
        /* ignore */
      }
    }
    conn.release();
  }

  if (saved.duplicateSubmit) {
    await storage.remove(key); // the first submission already has its file
    return ok(res, { reference: referenceOf(saved.id), duplicate_submit: true }, "Your application has been received.");
  }
  return ok(
    res,
    { reference: referenceOf(saved.id), job_title: jobTitle || GENERAL_LABEL },
    "Thank you! Your application has been received. Our HR team will contact you if your profile matches.",
    201,
  );
});

// ================================================================== CRM
const toRow = (r) => ({
  id: Number(r.id),
  reference: referenceOf(r.id),
  job_opening_id: r.job_opening_id === null || r.job_opening_id === undefined ? null : Number(r.job_opening_id),
  job_title: r.job_opening_id ? r.job_title || "(job removed)" : GENERAL_LABEL,
  is_general: r.job_opening_id === null || r.job_opening_id === undefined,
  job_is_deleted: Number(r.job_is_deleted) === 1,
  full_name: r.full_name,
  phone: r.phone,
  email: r.email,
  status: r.status,
  status_label: APP_STATUS_LABEL[r.status] || r.status,
  remarks: r.remarks || null,
  status_updated_by_name: r.status_updated_by_name || null,
  status_updated_at: r.status_updated_at || null,
  has_resume: true,
  resume_name: r.resume_name,
  resume_mime: r.resume_mime,
  resume_size: Number(r.resume_size) || 0,
  source: r.source,
  created_at: r.created_at,
  updated_at: r.updated_at,
  ...F.toResponse(r),
});

const readFilters = (req, forcedJobId) => {
  const q = req.query || {};
  const general = forcedJobId ? false : ["1", "true", "yes"].includes(R.clean(q.general).toLowerCase())
    || R.clean(q.job_id).toLowerCase() === "general";
  const jobRaw = forcedJobId || (general ? "" : R.clean(q.job_id));
  const status = R.clean(q.status).toUpperCase();
  const from = R.clean(q.from || q.from_date);
  const to = R.clean(q.to || q.to_date);
  if (from && !R.validDate(from)) throw new CareerError(400, "Invalid from date");
  if (to && !R.validDate(to)) throw new CareerError(400, "Invalid to date");
  if (status && !APP_STATUS[status]) throw new CareerError(400, "Invalid status");
  return {
    general,
    jobId: jobRaw ? R.idOf(jobRaw, "job") : undefined,
    status: status || undefined,
    search: R.clean(q.search).slice(0, 100) || undefined,
    from: from || undefined,
    to: to || undefined,
    page: Math.max(Number(q.page) || 1, 1),
    limit: Math.min(Math.max(Number(q.limit) || 20, 1), 100),
  };
};

const listWith = async (req, res, forcedJobId) => {
  const f = readFilters(req, forcedJobId);
  const out = await A.list(f);
  const counts = Object.fromEntries(Object.keys(APP_STATUS).map((s) => [s, 0]));
  let all = 0;
  for (const c of out.countRows) {
    counts[c.status] = Number(c.c) || 0;
    all += Number(c.c) || 0;
  }
  counts.ALL = all;
  return ok(res, {
    items: out.rows.map(toRow),
    counts,
    pagination: {
      page: f.page,
      limit: f.limit,
      total: out.total,
      total_pages: Math.max(Math.ceil(out.total / f.limit), 1),
    },
  });
};

// GET /careers/applications?job_id=&general=1&status=&search=&from=&to=&page=&limit=
exports.list = wrap(async (req, res) => listWith(req, res));

// GET /careers/jobs/:id/applications
exports.listForJob = wrap(async (req, res) => listWith(req, res, R.idOf(req.params.id, "job")));

// GET /careers/applications/:id  (+ history)
exports.detail = wrap(async (req, res) => {
  const id = R.idOf(req.params.id, "application");
  const row = await A.get(id);
  if (!row) throw new CareerError(404, "Application not found");
  const history = await A.history(id);
  return ok(res, {
    ...toRow(row),
    job: row.job_opening_id
      ? {
          id: Number(row.job_opening_id),
          title: row.job_title,
          status: row.job_status,
          location: row.job_location,
          application_deadline: R.ymd(row.job_deadline),
          is_deleted: Number(row.job_is_deleted) === 1,
        }
      : null,
    history: history.map((h) => ({
      id: Number(h.id),
      from_status: h.from_status,
      from_label: h.from_status ? APP_STATUS_LABEL[h.from_status] || h.from_status : null,
      to_status: h.to_status,
      to_label: APP_STATUS_LABEL[h.to_status] || h.to_status,
      remarks: h.remarks || null,
      changed_by_name: h.changed_by ? h.changed_by_name || `User #${h.changed_by}` : "Candidate",
      created_at: h.created_at,
    })),
  });
});

// PATCH /careers/applications/:id/status  body: { status, remarks }
exports.setStatus = wrap(async (req, res) => {
  const id = R.idOf(req.params.id, "application");
  const body = req.body || {};
  const status = R.clean(body.status).toUpperCase();
  
    const remarks = R.cleanOrNull(body.remarks);
  // documents to bring: only meaningful for Interview Scheduled; invalid keys are dropped
  const documents = status === APP_STATUS.INTERVIEW_SCHEDULED ? D.cleanKeys(body.documents) : [];
  if (!APP_STATUS[status]) fieldErrors({ status: "Select a valid status" });
  if (remarks && remarks.length > 1000) fieldErrors({ remarks: "Remarks can be at most 1000 characters" });
  if (status === APP_STATUS.REJECTED && !remarks) fieldErrors({ remarks: "Please enter a reason for rejecting" });

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const cur = await A.getForUpdate(conn, id);
    if (!cur) throw new CareerError(404, "Application not found");
    if (cur.status === status && !remarks) throw new CareerError(400, `The application is already ${APP_STATUS_LABEL[status]}`);
    await A.updateStatus(conn, id, { status, remarks, userId: req.user.id });
    await A.addHistory(conn, { applicationId: id, fromStatus: cur.status, toStatus: status, remarks, changedBy: req.user.id });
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
  const row = await A.get(id);
  return ok(res, toRow(row), `Status changed to ${APP_STATUS_LABEL[status]}`);
});

// GET /careers/applications/:id/resume[?download=1] -> the file, streamed (never a link)
const contentDisposition = (type, name) => {
  const ascii = String(name).replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
};

exports.resume = wrap(async (req, res) => {
  const id = R.idOf(req.params.id, "application");
  const info = await A.getResumeInfo(id);
  if (!info) throw new CareerError(404, "Application not found");
  if (!storage.isResumeKey(info.resume_path)) throw new CareerError(404, "Resume not found");

  let stream;
  try {
    stream = await storage.openStream(info.resume_path);
  } catch (e) {
    console.error("[careers] resume read failed:", e && (e.code || e.message));
    throw new CareerError(e && e.code === "NoSuchKey" ? 404 : 502, "The resume file could not be opened.", "RESUME_UNAVAILABLE");
  }
  const download = ["1", "true", "yes"].includes(R.clean((req.query || {}).download).toLowerCase());
  const ext = String(info.resume_name || "").split(".").pop().toLowerCase();
  const mime = { pdf: "application/pdf", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }[ext]
    || info.resume_mime
    || "application/octet-stream";

  res.status(200);
  res.set({
    "Content-Type": mime,
    "Content-Disposition": contentDisposition(download ? "attachment" : "inline", info.resume_name || `resume.${ext}`),
    "Cache-Control": "no-store, private",
    Pragma: "no-cache",
    "X-Content-Type-Options": "nosniff",
  });
  if (Number(info.resume_size) > 0) res.set("Content-Length", String(info.resume_size));
  stream.on("error", (e) => {
    console.error("[careers] resume stream error:", e && e.message);
    if (!res.headersSent) res.status(502).json({ success: false, message: "The resume file could not be opened." });
    else res.destroy(e);
  });
  stream.pipe(res);
});

// ------------------------------------------------------------------ candidate mail on status change
const MAIL_TIMEOUT_MS = 15000;

const mailFailureText = (e) => {
  const code = e && e.code;
  if (code === "EAUTH") return "mail server login failed (check the SMTP settings)";
  if (["ETIMEDOUT", "ESOCKET", "ECONNECTION", "ECONNREFUSED", "EDNS"].includes(code) || (e && e.message === "MAIL_TIMEOUT"))
    return "could not connect to the mail server";
  if (code === "EENVELOPE") return "the candidate's email address is not valid";
  return (e && e.message) || "unknown error";
};

// Never throws. Returns { sent, skipped, error }.
const mailCandidate = async (payload) => {
  let timer;
  try {
    const r = await Promise.race([
      sendApplicationStatusMail(payload),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("MAIL_TIMEOUT")), MAIL_TIMEOUT_MS);
      }),
    ]);
    return { sent: !!r.sent, skipped: !!r.skipped, error: null };
  } catch (e) {
    console.error("[careers] status mail failed:", e && (e.code || ""), e && e.message);
    return { sent: false, skipped: false, error: mailFailureText(e) };
  } finally {
    clearTimeout(timer);
  }
};

// PATCH /careers/applications/:id/status  body: { status, remarks }
// PATCH /careers/applications/:id/status  body: { status, remarks, documents }
exports.setStatus = wrap(async (req, res) => {
  const id = R.idOf(req.params.id, "application");
  const body = req.body || {};
  const status = R.clean(body.status).toUpperCase();
  const remarks = R.cleanOrNull(body.remarks);
  // documents to bring: only used for Interview Scheduled; optional, invalid keys are dropped
  const documents = status === APP_STATUS.INTERVIEW_SCHEDULED ? D.cleanKeys(body.documents) : [];

  if (!APP_STATUS[status]) fieldErrors({ status: "Select a valid status" });
  if (remarks && remarks.length > 1000) fieldErrors({ remarks: "Remarks can be at most 1000 characters" });
  if (status === APP_STATUS.REJECTED && !remarks) fieldErrors({ remarks: "Please enter a reason for rejecting" });

  const conn = await db.getConnection();
  let previousStatus = null;
  try {
    await conn.beginTransaction();
    const cur = await A.getForUpdate(conn, id);
    if (!cur) throw new CareerError(404, "Application not found");
    if (cur.status === status && !remarks) throw new CareerError(400, `The application is already ${APP_STATUS_LABEL[status]}`);
    previousStatus = cur.status;
    await A.updateStatus(conn, id, { status, remarks, userId: req.user.id });
    await A.addHistory(conn, { applicationId: id, fromStatus: cur.status, toStatus: status, remarks, changedBy: req.user.id });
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

  const row = await A.get(id);

  // mail the candidate only when the status really changed (after the commit)
  let mail = { sent: false, skipped: true, error: null };
  if (previousStatus !== status) {
    mail = await mailCandidate({
      email: row.email,
      name: row.full_name,
      status,
      jobTitle: row.job_opening_id ? row.job_title || "the position" : GENERAL_LABEL,
      reference: referenceOf(row.id),
      remarks,
      documents,
    });
  }

  return ok(res, { ...toRow(row), mail }, `Status changed to ${APP_STATUS_LABEL[status]}`);
});
// exports.setStatus = wrap(async (req, res) => {
//   const id = R.idOf(req.params.id, "application");
//   const body = req.body || {};
//   const status = R.clean(body.status).toUpperCase();
//   const remarks = R.cleanOrNull(body.remarks);
//   if (!APP_STATUS[status]) fieldErrors({ status: "Select a valid status" });
//   if (remarks && remarks.length > 1000) fieldErrors({ remarks: "Remarks can be at most 1000 characters" });
//   if (status === APP_STATUS.REJECTED && !remarks) fieldErrors({ remarks: "Please enter a reason for rejecting" });

//   const conn = await db.getConnection();
//   let previousStatus = null;
//   try {
//     await conn.beginTransaction();
//     const cur = await A.getForUpdate(conn, id);
//     if (!cur) throw new CareerError(404, "Application not found");
//     if (cur.status === status && !remarks) throw new CareerError(400, `The application is already ${APP_STATUS_LABEL[status]}`);
//     previousStatus = cur.status;
//     await A.updateStatus(conn, id, { status, remarks, userId: req.user.id });
//     await A.addHistory(conn, { applicationId: id, fromStatus: cur.status, toStatus: status, remarks, changedBy: req.user.id });
//     await conn.commit();
//   } catch (e) {
//     try {
//       await conn.rollback();
//     } catch (_) {
//       /* ignore */
//     }
//     throw e;
//   } finally {
//     conn.release();
//   }

//   const row = await A.get(id);

//   // mail the candidate only when the status really changed (after the commit)
//   let mail = { sent: false, skipped: true, error: null };
//   if (previousStatus !== status) {
//        mail = await mailCandidate({
//       email: row.email,
//       name: row.full_name,
//       status,
//       jobTitle: row.job_opening_id ? row.job_title || "the position" : GENERAL_LABEL,
//       reference: referenceOf(row.id),
//       remarks,
//       documents,
//     });
//   }

//   return ok(res, { ...toRow(row), mail }, `Status changed to ${APP_STATUS_LABEL[status]}`);
// });
exports._test = { referenceOf, toRow, lockName };
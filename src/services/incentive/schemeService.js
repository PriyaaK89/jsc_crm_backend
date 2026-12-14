// services/incentive/schemeService.js — NEW (Incentive Management, Release 1, Dec 2026)
// Scheme lifecycle: DRAFT -> ACTIVE -> PAUSED <-> ACTIVE -> CLOSED -> ARCHIVED
//   * DRAFT: everything editable; rules = version 1, replaced in place.
//   * ACTIVE / PAUSED: name, description and end date editable; a rule change creates a new
//     version (past calculations keep the version they were made with); measure, period type,
//     achievement scope and start date are fixed.
//   * CLOSED: read only (past periods can still be calculated); ARCHIVED: hidden, read only.
// Every change is written to incentive_audit_logs.
const db = require("../../config/db");
const S = require("../../models/incentive/incentiveScheme.model");
const T = require("../../models/incentive/incentiveTarget.model");
const managementSchemes = require("../../models/incentive/management/scheme.model"); // NEW (Incentive Management): target history
const A = require("../../models/incentive/incentiveApproval.model");
const C = require("./incentiveConstants");
const P = require("./periodService");
const { validateConfig, unitOf } = require("./schemeConfig");
const { bad, notFound, conflict } = require("./incentiveError");
const settingsService = require("./settingsService");

const text = (v, name, max, required = true) => {
  const s = v === undefined || v === null ? "" : String(v).trim();
  if (!s && required) throw bad(`${name} is required.`);
  if (s.length > max) throw bad(`${name} is too long (max ${max} characters).`);
  return s || null;
};
const dateOrNull = (v, name) => {
  if (v === undefined || v === null || v === "") return null;
  if (!P.isDate(String(v))) throw bad(`${name} must be a date (YYYY-MM-DD).`);
  return String(v);
};
const oneOf = (v, list, name) => {
  if (!list.includes(v)) throw bad(`${name} must be one of: ${list.join(", ")}.`);
  return v;
};
const positiveId = (v, name) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw bad(`${name} is invalid.`);
  return n;
};

// eligibility rules from the request: [{ rule_type, ref_id, is_exclude }]
const parseEligibility = (raw) => {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw bad("Eligibility must be a list.");
  const seen = new Set();
  return raw.map((r, i) => {
    const rule = {
      rule_type: oneOf(r.rule_type, ["DEPARTMENT", "JOB_ROLE", "USER"], `Eligibility rule ${i + 1} type`),
      ref_id: positiveId(r.ref_id, `Eligibility rule ${i + 1}`),
      is_exclude: r.is_exclude === true || r.is_exclude === 1 || r.is_exclude === "1",
    };
    if (rule.is_exclude && rule.rule_type !== "USER") throw bad("Only individual employees can be excluded.");
    const key = `${rule.rule_type}|${rule.ref_id}|${rule.is_exclude}`;
    if (seen.has(key)) throw bad("The same eligibility rule appears twice.");
    seen.add(key);
    return rule;
  });
};

const shape = (s) => (s ? { ...s, unit: s.config ? unitOf(s.measure, s.config) : null } : null);

const getSchemeOr404 = async (conn, id, opts) => {
  const s = await S.getScheme(conn, positiveId(id, "Scheme"), opts);
  if (!s) throw notFound("Scheme");
  // NEW (Incentive Management): Incentive Management schemes are managed only through /incentives/manage (their rules have another shape)
  if (s.scheme_kind === "V2") throw conflict("MANAGED_SCHEME", "This scheme was created in Incentive Management; open it there.");
  return s;
};

// ------------------------------------------------------------------------ reads
const listSchemes = async (q) => {
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 20, 1), 100);
  const page = Math.max(parseInt(q.page, 10) || 1, 1);
  const status = q.status ? oneOf(String(q.status), C.SCHEME_STATUSES, "Status") : null;
  const measure = q.measure ? oneOf(String(q.measure), C.MEASURES, "Measure") : null;
  const { rows, total } = await S.listSchemes(db, {
    status, measure, search: q.search ? String(q.search).trim().slice(0, 100) : null,
    includeArchived: q.include_archived === "1", limit, offset: (page - 1) * limit,
  });
  return { data: rows.map(shape), pagination: { page, limit, total, total_pages: Math.max(Math.ceil(total / limit), 1) } };
};

const getScheme = async (id) => {
  const s = await getSchemeOr404(db, id);
  const [versions, eligibility, periodRows] = await Promise.all([
    S.listVersions(db, s.id), S.getEligibility(db, s.id), S.listPeriodRows(db, s.id),
  ]);
  return { ...shape(s), versions, eligibility, defined_periods: periodRows, available_periods: P.listPeriods(s, periodRows) };
};

const eligibleEmployees = async (id) => {
  const s = await getSchemeOr404(db, id);
  return S.eligibleEmployees(db, s.id);
};

// ------------------------------------------------------------------------ create
const createScheme = async (req) => {
  await settingsService.assertEnabled(); // module switched off: refuse before validating anything
  const b = req.body || {};
  const actorId = Number(req.user.id);
  const measure = oneOf(b.measure, C.MEASURES, "Measure");
  const scheme = {
    name: text(b.name, "Scheme name", 150),
    description: text(b.description, "Description", 5000, false),
    measure,
    period_type: oneOf(b.period_type, C.PERIOD_TYPES, "Period type"),
    achievement_scope: oneOf(b.achievement_scope || "SELF", C.ACHIEVEMENT_SCOPES, "Achievement scope"),
    valid_from: dateOrNull(b.valid_from, "Start date"),
    valid_to: dateOrNull(b.valid_to, "End date"),
    created_by: actorId,
  };
  if (!scheme.valid_from) throw bad("Start date is required.");
  if (scheme.valid_to && scheme.valid_to < scheme.valid_from) throw bad("End date must be on or after the start date.");
  const method = oneOf(b.method, C.METHODS, "Calculation method");
  const targetSource = b.target_source;
  const config = validateConfig({ measure, method, target_source: targetSource, config: b.config });
  const eligibility = parseEligibility(b.eligibility) || [];

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    await settingsService.assertEnabled(conn);
    if (eligibility.length) {
      const missing = await S.missingRefs(conn, eligibility);
      if (missing.length) throw bad(`Unknown ${missing.join(", ")}.`);
    }
    const id = await S.insertScheme(conn, scheme);
    await S.insertVersion(conn, { scheme_id: id, version: 1, method, target_source: targetSource, config, formula_version: C.FORMULA_VERSION, note: "Created", created_by: actorId });
    if (eligibility.length) await S.replaceEligibility(conn, id, eligibility, actorId);
    await A.audit(conn, { entityType: "SCHEME", entityId: id, action: "CREATE", actorId, detail: { scheme, method, target_source: targetSource, config, eligibility } });
    await conn.commit();
    return getScheme(id);
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
};

// ------------------------------------------------------------------------ update
const updateScheme = async (req, id) => {
  await settingsService.assertEnabled(); // module switched off: refuse before validating anything
  const b = req.body || {};
  const actorId = Number(req.user.id);
  const rowVersion = Number(b.row_version);
  if (!Number.isInteger(rowVersion) || rowVersion < 1) throw bad("row_version is required (reload the scheme).");

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    await settingsService.assertEnabled(conn);
    const s = await getSchemeOr404(conn, id, { lock: true });
    if (s.row_version !== rowVersion) throw conflict("SCHEME_VERSION_CONFLICT", "This scheme was changed by someone else. Reload it before saving.");
    if (["CLOSED", "ARCHIVED"].includes(s.status)) throw conflict("SCHEME_NOT_EDITABLE", `A ${s.status.toLowerCase()} scheme cannot be changed.`);
    const isDraft = s.status === "DRAFT";

    const fields = {};
    if (b.name !== undefined) fields.name = text(b.name, "Scheme name", 150);
    if (b.description !== undefined) fields.description = text(b.description, "Description", 5000, false);
    if (b.valid_to !== undefined) fields.valid_to = dateOrNull(b.valid_to, "End date");
    const fixed = ["measure", "period_type", "achievement_scope", "valid_from"];
    if (isDraft) {
      if (b.measure !== undefined) fields.measure = oneOf(b.measure, C.MEASURES, "Measure");
      if (b.period_type !== undefined) fields.period_type = oneOf(b.period_type, C.PERIOD_TYPES, "Period type");
      if (b.achievement_scope !== undefined) fields.achievement_scope = oneOf(b.achievement_scope, C.ACHIEVEMENT_SCOPES, "Achievement scope");
      if (b.valid_from !== undefined) fields.valid_from = dateOrNull(b.valid_from, "Start date");
    } else {
      const changed = fixed.filter((k) => b[k] !== undefined && String(b[k]) !== String(s[k]));
      if (changed.length) throw conflict("SCHEME_FIELD_LOCKED", `${changed.join(", ")} cannot change after activation. Create a new scheme instead.`);
    }
    const validFrom = fields.valid_from || s.valid_from;
    const validTo = fields.valid_to !== undefined ? fields.valid_to : s.valid_to;
    if (!validFrom) throw bad("Start date is required.");
    if (validTo && validTo < validFrom) throw bad("End date must be on or after the start date.");

    // rules: only when sent
    let newVersion = null;
    const rulesSent = b.method !== undefined || b.target_source !== undefined || b.config !== undefined;
    if (rulesSent) {
      const measure = fields.measure || s.measure;
      const method = oneOf(b.method !== undefined ? b.method : s.method, C.METHODS, "Calculation method");
      const targetSource = b.target_source !== undefined ? b.target_source : s.target_source;
      const config = validateConfig({ measure, method, target_source: targetSource, config: b.config !== undefined ? b.config : s.config });
      if (isDraft) {
        await S.replaceDraftVersion(conn, { scheme_id: s.id, version: s.current_version, method, target_source: targetSource, config, formula_version: C.FORMULA_VERSION, note: "Draft edited" });
      } else {
        newVersion = s.current_version + 1;
        await S.insertVersion(conn, { scheme_id: s.id, version: newVersion, method, target_source: targetSource, config, formula_version: C.FORMULA_VERSION, note: text(b.version_note, "Version note", 255, false) || "Rules changed", created_by: actorId });
        fields.current_version = newVersion;
      }
    } else if (isDraft && fields.measure && fields.measure !== s.measure) {
      // measure changed without new rules: the stored rules must still be valid for it
      validateConfig({ measure: fields.measure, method: s.method, target_source: s.target_source, config: s.config });
    }

    if (Object.keys(fields).length) {
      const affected = await S.updateScheme(conn, s.id, fields, actorId, rowVersion);
      if (affected !== 1) throw conflict("SCHEME_VERSION_CONFLICT", "This scheme was changed by someone else. Reload it before saving.");
    }
    await A.audit(conn, { entityType: "SCHEME", entityId: s.id, action: newVersion ? "NEW_VERSION" : "UPDATE", actorId, detail: { before: s, changes: fields, rules: rulesSent ? { method: b.method, target_source: b.target_source, config: b.config } : null } });
    await conn.commit();
    return getScheme(s.id);
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
};

// ------------------------------------------------------------------------ lifecycle
const TRANSITIONS = {
  activate: { from: ["DRAFT"], to: "ACTIVE" },
  pause: { from: ["ACTIVE"], to: "PAUSED" },
  resume: { from: ["PAUSED"], to: "ACTIVE" },
  close: { from: ["ACTIVE", "PAUSED"], to: "CLOSED" },
  archive: { from: ["DRAFT", "CLOSED"], to: "ARCHIVED" },
};

const changeStatus = async (req, id, action) => {
  const t = TRANSITIONS[action];
  const actorId = Number(req.user.id);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    await settingsService.assertEnabled(conn);
    const s = await getSchemeOr404(conn, id, { lock: true });
    if (!t.from.includes(s.status)) throw conflict("SCHEME_STATUS", `A ${s.status.toLowerCase()} scheme cannot be ${action}d.`);
    const fields = { status: t.to };
    if (action === "activate") {
      const rules = await S.getEligibility(conn, s.id);
      if (!rules.some((r) => !r.is_exclude)) throw bad("Add at least one eligibility rule (department, job role or employee) before activating.");
      if (["CROP_SEASON", "CUSTOM"].includes(s.period_type) && !(await S.listPeriodRows(conn, s.id)).length) {
        throw bad("Define at least one period (with its own start and end dates) before activating.");
      }
      validateConfig({ measure: s.measure, method: s.method, target_source: s.target_source, config: s.config });
      fields.activated_by = actorId;
      fields.activated_at = new Date();
    }
    if (action === "close") { fields.closed_by = actorId; fields.closed_at = new Date(); }
    if (action === "archive" && s.status === "DRAFT" && (await S.countCalculations(conn, s.id))) {
      throw conflict("SCHEME_HAS_CALCULATIONS", "This draft has calculations and cannot be archived.");
    }
    const affected = await S.updateScheme(conn, s.id, fields, actorId, s.row_version);
    if (affected !== 1) throw conflict("SCHEME_VERSION_CONFLICT", "This scheme was changed by someone else. Reload and try again.");
    await A.audit(conn, { entityType: "SCHEME", entityId: s.id, action: action.toUpperCase(), actorId, detail: { from: s.status, to: t.to } });
    await conn.commit();
    return getScheme(s.id);
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
};

// ------------------------------------------------------------------------ eligibility
const replaceEligibility = async (req, id) => {
  await settingsService.assertEnabled(); // module switched off: refuse before validating anything
  const actorId = Number(req.user.id);
  const rules = parseEligibility((req.body || {}).rules);
  if (!rules) throw bad("rules is required.");
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    await settingsService.assertEnabled(conn);
    const s = await getSchemeOr404(conn, id, { lock: true });
    if (!["DRAFT", "ACTIVE", "PAUSED"].includes(s.status)) throw conflict("SCHEME_NOT_EDITABLE", `Eligibility of a ${s.status.toLowerCase()} scheme cannot change.`);
    if (s.status !== "DRAFT" && !rules.some((r) => !r.is_exclude)) throw bad("An active scheme needs at least one eligibility rule.");
    const missing = await S.missingRefs(conn, rules);
    if (missing.length) throw bad(`Unknown ${missing.join(", ")}.`);
    const before = await S.getEligibility(conn, s.id);
    await S.replaceEligibility(conn, s.id, rules, actorId);
    await A.audit(conn, { entityType: "SCHEME", entityId: s.id, action: "ELIGIBILITY", actorId, detail: { before, after: rules } });
    await conn.commit();
    return S.getEligibility(db, s.id);
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
};

// ------------------------------------------------------------------------ defined periods
const addPeriod = async (req, id) => {
  await settingsService.assertEnabled(); // module switched off: refuse before validating anything
  const actorId = Number(req.user.id);
  const b = req.body || {};
  const label = text(b.label, "Period name", 80);
  const start = dateOrNull(b.start_date, "Period start");
  const end = dateOrNull(b.end_date, "Period end");
  if (!start || !end) throw bad("Period start and end are required.");
  if (end < start) throw bad("Period end must be on or after its start.");
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    await settingsService.assertEnabled(conn);
    const s = await getSchemeOr404(conn, id, { lock: true });
    if (!["CROP_SEASON", "CUSTOM"].includes(s.period_type)) throw bad("Only crop-season and custom schemes have defined periods.");
    if (!["DRAFT", "ACTIVE", "PAUSED"].includes(s.status)) throw conflict("SCHEME_NOT_EDITABLE", `Periods of a ${s.status.toLowerCase()} scheme cannot change.`);
    if (!P.overlaps(start, end, s.valid_from, s.valid_to)) throw bad("The period is outside the scheme's validity.");
    const existing = await S.listPeriodRows(conn, s.id);
    const clash = existing.find((r) => P.overlaps(start, end, r.start_date, r.end_date));
    if (clash) throw conflict("PERIOD_OVERLAP", `Overlaps the period "${clash.label}" (${clash.start_date} to ${clash.end_date}).`);
    const periodId = await S.insertPeriodRow(conn, { schemeId: s.id, label, start, end, actorId });
    await A.audit(conn, { entityType: "SCHEME", entityId: s.id, action: "PERIOD_ADD", actorId, detail: { period_id: periodId, label, start, end } });
    await conn.commit();
    return S.listPeriodRows(db, s.id);
  } catch (err) {
    await conn.rollback();
    if (err && err.code === "ER_DUP_ENTRY") throw conflict("PERIOD_EXISTS", "This period already exists.");
    throw err;
  } finally {
    conn.release();
  }
};

const removePeriod = async (req, id, periodId) => {
  const actorId = Number(req.user.id);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    await settingsService.assertEnabled(conn);
    const s = await getSchemeOr404(conn, id, { lock: true });
    const row = (await S.listPeriodRows(conn, s.id)).find((r) => Number(r.id) === Number(periodId));
    if (!row) throw notFound("Period");
    if (await S.countCalculations(conn, s.id, { start: row.start_date, end: row.end_date })) {
      throw conflict("PERIOD_HAS_CALCULATIONS", "This period already has calculations and cannot be removed.");
    }
    await S.deletePeriodRow(conn, s.id, row.id);
    await A.audit(conn, { entityType: "SCHEME", entityId: s.id, action: "PERIOD_REMOVE", actorId, detail: row });
    await conn.commit();
    return S.listPeriodRows(db, s.id);
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
};

// ------------------------------------------------------------------------ scheme targets
const periodFromQuery = async (s, q) => {
  const defined = await S.listPeriodRows(db, s.id);
  return P.resolvePeriod(s, { period_key: q.period_key, period_id: q.period_id }, defined);
};

const getSchemeTargets = async (id, q) => {
  const s = await getSchemeOr404(db, id);
  if (s.target_source !== "SCHEME_TARGET") throw bad("This scheme does not use scheme targets.");
  const period = await periodFromQuery(s, q);
  const [employees, targets] = await Promise.all([S.eligibleEmployees(db, s.id), T.listSchemeTargets(db, { schemeId: s.id, start: period.start, end: period.end })]);
  const byEmp = new Map(targets.map((t) => [Number(t.employee_id), t]));
  return {
    period,
    rows: employees.map((e) => ({ employee_id: Number(e.id), employee_name: e.name, job_role: e.job_role_name, target_value: byEmp.has(Number(e.id)) ? Number(byEmp.get(Number(e.id)).target_value) : null })),
  };
};

const saveSchemeTargets = async (req, id) => {
  await settingsService.assertEnabled(); // module switched off: refuse before validating anything
  const actorId = Number(req.user.id);
  const b = req.body || {};
  if (!Array.isArray(b.rows) || !b.rows.length) throw bad("rows is required.");
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    await settingsService.assertEnabled(conn);
    const s = await getSchemeOr404(conn, id, { lock: true });
    if (s.target_source !== "SCHEME_TARGET") throw bad("This scheme does not use scheme targets.");
    if (!["DRAFT", "ACTIVE", "PAUSED"].includes(s.status)) throw conflict("SCHEME_NOT_EDITABLE", "Targets of this scheme cannot change.");
    const defined = await S.listPeriodRows(conn, s.id);
    const period = P.resolvePeriod(s, { period_key: b.period_key, period_id: b.period_id }, defined);
    const eligible = new Set((await S.eligibleEmployees(conn, s.id)).map((e) => Number(e.id)));
    const changes = [];
    for (const r of b.rows) {
      const employeeId = positiveId(r.employee_id, "Employee");
      if (!eligible.has(employeeId)) throw bad(`Employee ${employeeId} is not eligible for this scheme.`);
      const value = Number(r.target_value);
      if (!Number.isFinite(value) || value < 0) throw bad(`Target for employee ${employeeId} must be 0 or more.`);
      const [[locked]] = await conn.query(
        `SELECT COUNT(*) AS n FROM incentive_calculations WHERE scheme_id = ? AND employee_id = ? AND period_start = ? AND period_end = ? AND status NOT IN ('CALCULATED','REJECTED')`,
        [s.id, employeeId, period.start, period.end]
      );
      if (Number(locked.n)) throw conflict("CALCULATION_LOCKED", `Employee ${employeeId}'s incentive for ${period.label} is already in approval; its target cannot change.`);
      // NEW (Incentive Management, decision 43): every create / edit is also written to incentive_scheme_target_history
      const before = await managementSchemes.findTarget(conn, { schemeId: s.id, employeeId, targetType: "", start: period.start, end: period.end });
      await T.upsertSchemeTarget(conn, { schemeId: s.id, employeeId, start: period.start, end: period.end, value, actorId });
      if (!before || Number(before.target_value) !== Number(value)) {
        const after = await managementSchemes.findTarget(conn, { schemeId: s.id, employeeId, targetType: "", start: period.start, end: period.end });
        await managementSchemes.insertTargetHistory(conn, {
          target_id: after ? after.id : null, action: before ? "UPDATE" : "CREATE", scheme_id: s.id, employee_id: employeeId,
          target_type: "", period_start: period.start, period_end: period.end, old_value: before ? before.target_value : null,
          new_value: value, unit: null, reason: null, changed_by: actorId,
        });
      }
      changes.push({ employee_id: employeeId, target_value: value });
    }
    await A.audit(conn, { entityType: "SCHEME", entityId: s.id, action: "TARGETS", actorId, detail: { period, changes } });
    await conn.commit();
    return getSchemeTargets(s.id, { period_key: b.period_key, period_id: b.period_id });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
};

module.exports = {
  listSchemes, getScheme, eligibleEmployees, createScheme, updateScheme, changeStatus,
  replaceEligibility, addPeriod, removePeriod, getSchemeTargets, saveSchemeTargets, getSchemeOr404,
};

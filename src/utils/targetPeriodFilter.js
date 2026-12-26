// utils/targetPeriodFilter.js — NEW (Dec 2026): period filter for the APK target sections
// (Dashboard "My Targets", "Group Target", My Team -> Team Dashboard).
//
// Filters: MONTHLY | QUARTERLY | HALF_YEARLY | YEARLY (the target's own duration_type) or
// ASSIGNED (default): the target(s) running today in the period they were assigned; when an
// employee has several running targets of one type, the shortest period is used (Monthly
// before Quarterly before Half-Yearly before Yearly) so different periods are never added up.
// There is no custom date range. Achievement is always counted over each target's own
// assigned start_date..end_date (unchanged calculation).
const db = require("../config/db");
const visitTargetModel = require("../models/visitTargetTemplate.model");

const DURATIONS = ["MONTHLY", "QUARTERLY", "HALF_YEARLY", "YEARLY"];
const RANK = { MONTHLY: 1, QUARTERLY: 2, HALF_YEARLY: 3, YEARLY: 4 };
const LABEL = { MONTHLY: "Monthly", QUARTERLY: "Quarterly", HALF_YEARLY: "Half-Yearly", YEARLY: "Yearly", ASSIGNED: "Assigned period" };

// visit targets use their own frequencies (visit_target_templates.frequency)
const VISIT_RANK = { DAILY: 0, WEEKLY: 1, FORTNIGHT: 2, MONTHLY: 3 };

/** "" / undefined / "ASSIGNED" -> ASSIGNED; one of DURATIONS -> that; anything else -> error */
const parsePeriod = (value) => {
  const v = String(value === undefined || value === null ? "" : value).trim().toUpperCase();
  if (!v || v === "ASSIGNED") return { mode: "ASSIGNED", duration: null };
  if (DURATIONS.includes(v)) return { mode: "DURATION", duration: v };
  return { error: "duration_type must be MONTHLY, QUARTERLY, HALF_YEARLY, YEARLY or ASSIGNED" };
};

const ymd = (v) => (v ? String(v).slice(0, 10) : null);

/** ASSIGNED: per employee + target type keep only the rows of the shortest running period */
const pickAssigned = (rows) => {
  const best = new Map();
  rows.forEach((r) => {
    const key = `${r.user_id}|${r.target_type}`;
    const rank = RANK[r.duration_type] || 99;
    if (!best.has(key) || rank < best.get(key)) best.set(key, rank);
  });
  return rows.filter((r) => (RANK[r.duration_type] || 99) === best.get(`${r.user_id}|${r.target_type}`));
};

/** Earliest start / latest end of the rows shown (for the "period" label) */
const spanOf = (rows) => {
  let start = null;
  let end = null;
  rows.forEach((r) => {
    const s = ymd(r.start_date || r.period_start);
    const e = ymd(r.end_date || r.period_end);
    if (s && (!start || s < start)) start = s;
    if (e && (!end || e > end)) end = e;
  });
  return { start_date: start, end_date: end };
};

/** Period description returned to the APK */
const describe = (period, rows) => {
  const durations = [...new Set(rows.map((r) => r.duration_type).filter(Boolean))];
  return {
    mode: period.mode,
    duration_type: period.mode === "DURATION" ? period.duration : durations.length === 1 ? durations[0] : null,
    label: period.mode === "DURATION" ? LABEL[period.duration] : LABEL.ASSIGNED,
    durations,
    ...spanOf(rows),
  };
};

/**
 * Visit targets running today for these employees, by the same filter:
 * ASSIGNED -> each employee's shortest running assignment; MONTHLY -> MONTHLY assignments;
 * QUARTERLY / HALF_YEARLY / YEARLY -> none (visit targets are Daily / Weekly / Fortnight / Monthly).
 * Returns { total_target, total_achieved, achievement_percent, start_date, end_date, frequency,
 * member_count } or null when nothing is assigned. Achievement = verified visits in the
 * assignment period (existing getAssignmentProgress).
 */
const visitSummary = async (employeeIds, period, runner = db) => {
  if (!Array.isArray(employeeIds) || !employeeIds.length) return null;
  if (period.mode === "DURATION" && period.duration !== "MONTHLY") return null;

  const [assignments] = await runner.query(
    `SELECT a.id, a.employee_id, a.period_start, a.period_end, t.frequency
       FROM visit_target_assignments a
       LEFT JOIN visit_target_templates t ON t.id = a.template_id
      WHERE a.employee_id IN (?)
        AND a.status = 'ACTIVE'
        AND a.period_start <= CURDATE() AND a.period_end >= CURDATE()`,
    [employeeIds],
  );

  let chosen = assignments;
  if (period.mode === "DURATION") {
    chosen = assignments.filter((a) => String(a.frequency || "").toUpperCase() === "MONTHLY");
  } else {
    const best = new Map();
    assignments.forEach((a) => {
      const r = VISIT_RANK[String(a.frequency || "").toUpperCase()];
      const rank = r === undefined ? 99 : r;
      const cur = best.get(a.employee_id);
      if (!cur || rank < cur.rank) best.set(a.employee_id, { rank, id: a.id });
    });
    const ids = new Set([...best.values()].map((b) => b.id));
    chosen = assignments.filter((a) => ids.has(a.id));
  }
  if (!chosen.length) return null;

  let target = 0;
  let achieved = 0;
  const members = new Set();
  for (const a of chosen) {
    const progress = await visitTargetModel.getAssignmentProgress(a.id);
    if (!progress) continue;
    (progress.breakdown || []).forEach((b) => {
      target += Number(b.target_value) || 0;
      achieved += Number(b.achieved) || 0;
    });
    members.add(a.employee_id);
  }
  const frequencies = [...new Set(chosen.map((a) => a.frequency).filter(Boolean))];
  return {
    total_target: target,
    total_achieved: achieved,
    achievement_percent: target > 0 ? Number(((achieved / target) * 100).toFixed(2)) : 0,
    frequency: frequencies.length === 1 ? frequencies[0] : null,
    member_count: members.size,
    ...spanOf(chosen),
  };
};

/**
 * NEW (Package Z): the filter periods that have a target running today for these employees,
 * in filter order, e.g. ["MONTHLY", "YEARLY"]. Sales / Collection / New Distributor targets
 * (employee_targets.duration_type) plus "MONTHLY" when a Monthly visit target is running
 * (the Monthly filter shows it). Used by the APK filter to mark periods with / without a target.
 */
const assignedDurations = async (employeeIds, runner = db) => {
  if (!Array.isArray(employeeIds) || !employeeIds.length) return [];
  const [rows] = await runner.query(
    `SELECT DISTINCT et.duration_type
       FROM employee_targets et
      WHERE et.user_id IN (?)
        AND et.start_date <= CURDATE() AND et.end_date >= CURDATE()`,
    [employeeIds],
  );
  const found = new Set(rows.map((r) => String(r.duration_type || "").toUpperCase()));
  if (!found.has("MONTHLY")) {
    const [visits] = await runner.query(
      `SELECT a.id
         FROM visit_target_assignments a
         LEFT JOIN visit_target_templates t ON t.id = a.template_id
        WHERE a.employee_id IN (?)
          AND a.status = 'ACTIVE'
          AND UPPER(t.frequency) = 'MONTHLY'
          AND a.period_start <= CURDATE() AND a.period_end >= CURDATE()
        LIMIT 1`,
      [employeeIds],
    );
    if (visits.length) found.add("MONTHLY");
  }
  return DURATIONS.filter((d) => found.has(d));
};

module.exports = { DURATIONS, RANK, LABEL, parsePeriod, pickAssigned, spanOf, describe, visitSummary, assignedDurations };

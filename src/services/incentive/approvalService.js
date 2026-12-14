// services/incentive/approvalService.js — NEW (Incentive Management, Release 1, Dec 2026)
// One approval workflow for the CRM and the APK (decisions C1-C4):
//   submit  -> the switched-on levels are copied onto the calculation (chain_json)
//   approve -> next step; the last step locks the calculation (status APPROVED)
//   reject  -> back to REJECTED with a reason (can be recalculated and submitted again)
//   hold    -> ON_HOLD with a note; release -> back to the same step
// Rules (always enforced, also in permission audit mode):
//   * nobody acts on their own incentive;
//   * one person approves at most one step of a calculation per approval round;
//   * step "Reporting Manager": the employee's manager (Beat Plan rule) or Admin / Super Admin;
//     other steps: holders of that level's permission (Admin / Super Admin always qualify);
//   * the last step of a calculation above the admin threshold: Admin / Super Admin only (C4);
//   * every action is written to incentive_approval_history (append-only).
const db = require("../../config/db");
const CM = require("../../models/incentive/incentiveCalculation.model");
const A = require("../../models/incentive/incentiveApproval.model");
const P = require("./periodService");
const { loadAccess, has, resolveManager, INC } = require("./incentivePermissions");
const { bad, notFound, forbidden, conflict } = require("./incentiveError");
const settingsService = require("./settingsService");
const managementNotify = require("./management/notify"); // NEW (Incentive Management): INC_APPROVED notification on final approval (decision 38)

const reasonText = (v, name, min = 3) => {
  const s = String(v === undefined || v === null ? "" : v).trim();
  if (s.length < min) throw bad(`${name} is required (at least ${min} characters).`);
  if (s.length > 1000) throw bad(`${name} is too long (max 1000 characters).`);
  return s;
};

// ---------------------------------------------------------------------- chain
const buildChain = async (conn, calc) => {
  const [levels, settings] = await Promise.all([A.getLevels(conn), settingsService.getSettings(conn)]);
  const amount = Number(calc.final_amount);
  const steps = [];
  const skipped = [];
  for (const l of levels) {
    if (!l.is_enabled) continue;
    if (l.min_amount !== null && !(amount > l.min_amount)) {
      skipped.push({ level_no: l.level_no, level_name: l.level_name, reason: `amount not above ${l.min_amount}` });
      continue;
    }
    if (l.actor_type === "REPORTING_MANAGER") {
      const mgr = await resolveManager(conn, calc.employee_id);
      if (!mgr) {
        if (l.skip_if_no_actor) { skipped.push({ level_no: l.level_no, level_name: l.level_name, reason: "employee has no active reporting manager" }); continue; }
        throw conflict("NO_MANAGER", "This employee has no active reporting manager, and the Reporting Manager level cannot be skipped (Incentive Settings).");
      }
      steps.push({ level_no: l.level_no, level_name: l.level_name, actor_type: l.actor_type, manager_id: mgr.id, manager_name: mgr.name });
    } else {
      steps.push({ level_no: l.level_no, level_name: l.level_name, actor_type: l.actor_type, permission_code: l.permission_code });
    }
  }
  if (!steps.length) throw conflict("NO_APPROVAL_LEVELS", "No approval level applies. Check Incentive Settings.");
  const threshold = settings.final_admin_threshold;
  // NEW (Incentive Management): a record flagged Over budget also needs Admin / Super Admin at the final step (plan C4)
  const thresholdException = (threshold !== null && amount > threshold) || Number(calc.over_budget) === 1;
  if (thresholdException) steps[steps.length - 1].admin_only = true;
  return { steps, skipped, thresholdException };
};

// ---------------------------------------------------------------------- who may act
/**
 * @returns { ok, acted_as, reason }
 */
const canAct = async (conn, access, userId, calc) => {
  if (!access || access.isActive === false) return { ok: false, reason: "Your account is not active." };
  if (!["IN_APPROVAL", "ON_HOLD"].includes(calc.status)) return { ok: false, reason: `This incentive is ${calc.status.toLowerCase().replace("_", " ")}.` };
  const step = calc.chain[calc.current_step];
  if (!step) return { ok: false, reason: "No approval step is open." };
  if (Number(calc.employee_id) === Number(userId)) return { ok: false, reason: "You cannot act on your own incentive." };
  const already = await A.approversInRound(conn, calc.id, calc.approval_round);
  if (already.includes(Number(userId))) return { ok: false, reason: "You already approved this incentive at another level." };
  if (step.admin_only && !access.isAdmin) return { ok: false, reason: "Above the admin approval threshold: only Admin or Super Admin can give final approval." };
  if (step.actor_type === "REPORTING_MANAGER") {
    if (Number(step.manager_id) === Number(userId)) return { ok: true, acted_as: "MANAGER", step };
    if (access.isAdmin) return { ok: true, acted_as: "ADMIN", step };
    return { ok: false, reason: "Waiting for the employee's reporting manager." };
  }
  if (access.isAdmin) return { ok: true, acted_as: "ADMIN", step };
  if (access.codes.has(step.permission_code)) return { ok: true, acted_as: "PERMISSION", step };
  return { ok: false, reason: `Waiting for ${step.level_name}.` };
};

// ---------------------------------------------------------------------- shared transaction helper
const withCalcLock = async (id, fn) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    await settingsService.assertEnabled(conn);
    const calc = await CM.getCalc(conn, Number(id), { lock: true });
    if (!calc) throw notFound("Incentive calculation");
    const out = await fn(conn, calc);
    await conn.commit();
    return out;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
};

const write = async (conn, calc, fields) => {
  const affected = await CM.setApprovalState(conn, calc.id, fields, calc.row_version);
  if (affected !== 1) throw conflict("CALCULATION_CHANGED", "This incentive was changed by someone else. Reload it.");
};

// ---------------------------------------------------------------------- submit
const submit = async (req, id) => {
  await settingsService.assertEnabled();
  const userId = Number(req.user.id);
  const access = await loadAccess(req);
  if (!has(access, INC.RUN)) throw forbidden("You do not have permission to submit incentives for approval.");
  await withCalcLock(id, async (conn, calc) => {
    if (!["CALCULATED", "REJECTED"].includes(calc.status)) throw conflict("CALCULATION_STATUS", `This incentive is already ${calc.status.toLowerCase().replace("_", " ")}.`);
    if (!(calc.period_end < P.todayIst())) throw conflict("PERIOD_OPEN", `${calc.period_label} has not ended yet; submit it after ${calc.period_end}.`);
    if (!(Number(calc.final_amount) > 0)) throw conflict("NOTHING_TO_APPROVE", "The incentive amount is 0; there is nothing to approve.");
    const { steps, skipped, thresholdException } = await buildChain(conn, calc);
    const round = Number(calc.approval_round) + 1;
    await write(conn, calc, {
      status: "IN_APPROVAL", approval_round: round, current_step: 0, chain_json: steps,
      threshold_exception: thresholdException ? 1 : 0, submitted_by: userId, submitted_at: new Date(),
    });
    await A.insertHistory(conn, { calculation_id: calc.id, approval_round: round, step_index: null, level_no: null, level_name: null, action: "SUBMIT", actor_id: userId, acted_as: "SUBMITTER", remarks: req.body && req.body.remarks ? String(req.body.remarks) : null, from_status: calc.status, to_status: "IN_APPROVAL", amount: calc.final_amount });
    for (const s of skipped) {
      await A.insertHistory(conn, { calculation_id: calc.id, approval_round: round, step_index: null, level_no: s.level_no, level_name: s.level_name, action: "SKIP", actor_id: null, acted_as: "SYSTEM", remarks: s.reason, from_status: "IN_APPROVAL", to_status: "IN_APPROVAL", amount: calc.final_amount });
    }
  });
  return CM.getCalc(db, Number(id));
};

// ---------------------------------------------------------------------- approve / reject / hold / release
const act = async (req, id, action) => {
  await settingsService.assertEnabled();
  const userId = Number(req.user.id);
  const access = await loadAccess(req);
  const b = req.body || {};
  const remarks = action === "REJECT" ? reasonText(b.reason, "Rejection reason")
    : action === "HOLD" ? reasonText(b.note, "Hold note")
      : (b.remarks ? String(b.remarks).trim().slice(0, 1000) : null);

  await withCalcLock(id, async (conn, calc) => {
    if (action === "RELEASE" && calc.status !== "ON_HOLD") throw conflict("CALCULATION_STATUS", "This incentive is not on hold.");
    if (["APPROVE", "HOLD"].includes(action) && calc.status !== "IN_APPROVAL") {
      throw conflict("CALCULATION_STATUS", calc.status === "ON_HOLD" ? "This incentive is on hold; release it first." : `This incentive is ${calc.status.toLowerCase().replace("_", " ")}.`);
    }
    const who = await canAct(conn, access, userId, calc);
    if (!who.ok) throw forbidden(who.reason);
    const step = who.step;
    const base = { calculation_id: calc.id, approval_round: calc.approval_round, step_index: calc.current_step, level_no: step.level_no, level_name: step.level_name, actor_id: userId, acted_as: who.acted_as, remarks, amount: calc.final_amount };

    if (action === "APPROVE") {
      const last = calc.current_step >= calc.chain.length - 1;
      if (last) {
        await write(conn, calc, { status: "APPROVED", current_step: null, approved_by: userId, locked_at: new Date() });
        await A.insertHistory(conn, { ...base, action: "APPROVE", from_status: "IN_APPROVAL", to_status: "APPROVED" });
        await A.insertHistory(conn, { ...base, action: "LOCK", actor_id: userId, acted_as: "SYSTEM", remarks: "Final approval: calculation locked.", from_status: "APPROVED", to_status: "APPROVED" });
        // NEW (Incentive Management): tell the employee, once, inside this transaction (decision 38)
        await managementNotify.approved(conn, { employeeId: calc.employee_id, calculationId: calc.id, schemeCode: calc.scheme_code, periodLabel: calc.period_label, amount: calc.final_amount });
      } else {
        await write(conn, calc, { current_step: calc.current_step + 1 });
        await A.insertHistory(conn, { ...base, action: "APPROVE", from_status: "IN_APPROVAL", to_status: "IN_APPROVAL" });
      }
    } else if (action === "REJECT") {
      await write(conn, calc, { status: "REJECTED", current_step: null });
      await A.insertHistory(conn, { ...base, action: "REJECT", from_status: calc.status, to_status: "REJECTED" });
    } else if (action === "HOLD") {
      await write(conn, calc, { status: "ON_HOLD" });
      await A.insertHistory(conn, { ...base, action: "HOLD", from_status: "IN_APPROVAL", to_status: "ON_HOLD" });
    } else if (action === "RELEASE") {
      await write(conn, calc, { status: "IN_APPROVAL" });
      await A.insertHistory(conn, { ...base, action: "RELEASE", from_status: "ON_HOLD", to_status: "IN_APPROVAL" });
    }
  });
  return CM.getCalc(db, Number(id));
};

// several at once; each in its own transaction, results reported per id
const bulk = async (req) => {
  const b = req.body || {};
  const action = String(b.action || "").toUpperCase();
  if (!["SUBMIT", "APPROVE", "REJECT", "HOLD", "RELEASE"].includes(action)) throw bad("action must be SUBMIT, APPROVE, REJECT, HOLD or RELEASE.");
  const ids = Array.isArray(b.ids) ? [...new Set(b.ids.map(Number))] : [];
  if (!ids.length || ids.some((i) => !Number.isInteger(i) || i <= 0)) throw bad("ids must be a list of calculation ids.");
  if (ids.length > 200) throw bad("At most 200 incentives at a time.");
  const results = [];
  for (const id of ids) {
    try {
      const calc = action === "SUBMIT" ? await submit(req, id) : await act(req, id, action);
      results.push({ id, ok: true, status: calc.status });
    } catch (err) {
      results.push({ id, ok: false, error_type: err.code || "SERVER_ERROR", message: err.isIncentiveError ? err.message : "Failed." });
    }
  }
  return { action, results, done: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
};

// ---------------------------------------------------------------------- queue
const pendingForUser = async (req) => {
  const userId = Number(req.user.id);
  const access = await loadAccess(req);
  const waiting = await CM.listWaiting(db);
  const out = [];
  for (const calc of waiting) {
    const who = await canAct(db, access, userId, calc);
    if (who.ok) out.push({ ...calc, formula: undefined, my_step: { level_no: who.step.level_no, level_name: who.step.level_name, acted_as: who.acted_as } });
  }
  return out;
};

module.exports = { submit, act, bulk, pendingForUser, canAct, buildChain };

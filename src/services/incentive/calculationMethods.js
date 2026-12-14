// services/incentive/calculationMethods.js — NEW (Incentive Management, Release 1, Dec 2026)
// Pure functions: achievement + target + scheme rules -> amount, with every step written out
// (the steps are stored in formula_json so each figure can be traced and explained).
const { FORMULA_VERSION } = require("./incentiveConstants");

const r2 = (x) => Math.round((Number(x) + Number.EPSILON) * 100) / 100;
const r3 = (x) => Math.round((Number(x) + Number.EPSILON) * 1000) / 1000;

/**
 * @param method  SLAB | PERCENT_OF_ACHIEVEMENT | FIXED | PER_UNIT
 * @param config  normalised scheme config
 * @param input   { target: number|null, achieved: number }
 * @returns { eligible, reason, achievement_pct, gross, final, cap_applied, slab, steps[], formula_version }
 */
const compute = (method, config, { target, achieved }) => {
  const steps = [];
  const a = r3(achieved || 0);
  const hasTarget = target !== null && target !== undefined && Number(target) > 0;
  const pct = hasTarget ? r2((a / Number(target)) * 100) : null;
  const out = { eligible: false, reason: null, achievement_pct: pct, gross: 0, final: 0, cap_applied: false, slab: null, steps, formula_version: FORMULA_VERSION };

  steps.push(`Achieved = ${a}`);
  if (hasTarget) steps.push(`Target = ${r3(target)}; achievement = ${a} / ${r3(target)} x 100 = ${pct}%`);
  else if (target !== null && target !== undefined) steps.push("Target = 0");

  const needsTarget = method === "SLAB" || config.min_achievement_pct !== null;
  if (needsTarget && !hasTarget) {
    out.reason = "NO_TARGET";
    steps.push("No target for this employee and period: no incentive.");
    return out;
  }
  if (config.min_achievement_pct !== null && pct < config.min_achievement_pct) {
    out.reason = "BELOW_MIN_ACHIEVEMENT";
    steps.push(`Achievement ${pct}% is below the minimum ${config.min_achievement_pct}%: no incentive.`);
    return out;
  }
  if (config.min_achieved_value !== null && a < config.min_achieved_value) {
    out.reason = "BELOW_MIN_VALUE";
    steps.push(`Achieved ${a} is below the minimum ${config.min_achieved_value}: no incentive.`);
    return out;
  }

  let gross = 0;
  if (method === "SLAB") {
    const slab = config.slabs.find((s) => pct >= s.from_pct && (s.to_pct === null || pct < s.to_pct));
    if (!slab) {
      out.reason = "NO_SLAB";
      steps.push(`No slab covers ${pct}%: no incentive.`);
      return out;
    }
    out.slab = slab;
    const range = `${slab.from_pct}%${slab.to_pct === null ? "+" : ` to below ${slab.to_pct}%`}`;
    if (slab.amount_type === "FIXED") {
      gross = slab.value;
      steps.push(`Slab ${range}: fixed ${slab.value}`);
    } else {
      gross = (a * slab.value) / 100;
      steps.push(`Slab ${range}: ${slab.value}% of ${a} = ${r2(gross)}`);
    }
  } else if (method === "PERCENT_OF_ACHIEVEMENT") {
    gross = (a * config.rate_pct) / 100;
    steps.push(`${config.rate_pct}% of ${a} = ${r2(gross)}`);
  } else if (method === "FIXED") {
    gross = config.amount;
    steps.push(`Condition met: fixed ${config.amount}`);
  } else if (method === "PER_UNIT") {
    const units = Math.floor(a / config.unit_size);
    gross = units * config.rate;
    steps.push(config.unit_size === 1
      ? `${units} x ${config.rate} = ${r2(gross)}`
      : `floor(${a} / ${config.unit_size}) = ${units} units x ${config.rate} = ${r2(gross)}`);
  }
  gross = r2(gross);
  let final = gross;
  if (config.cap_amount !== null && final > config.cap_amount) {
    final = r2(config.cap_amount);
    out.cap_applied = true;
    steps.push(`Cap ${config.cap_amount} applied: ${gross} -> ${final}`);
  }
  out.eligible = final > 0;
  if (!out.eligible) out.reason = "ZERO_AMOUNT";
  out.gross = gross;
  out.final = final;
  steps.push(`Incentive = ${final}`);
  return out;
};

module.exports = { compute, r2, r3 };

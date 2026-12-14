// services/incentive/management/methods.js — NEW (Incentive Management, Dec 2026)
// The prototype's 10 calculation methods (server/engine.js evaluateEmployee) as pure functions:
// inputs prepared by the engine from your real tables -> amount, with every step written out
// (stored in formula_json). Two confirmed changes to the prototype:
//   * decision 24: a target-based method with no valid target pays Rs 0 with "No target available"
//     (the prototype fell back to a value-based target);
//   * decision 28: Weighted Multi-Target with ANY missing or invalid target pays Rs 0 and names each
//     missing target type (the prototype counted it as 0%).
const { r2, r3 } = require("./common");

const pctOf = (a, b) => (b > 0 ? r2((a / b) * 100) : 0);
const NO_TARGET = "No target available";

// prototype slabFor: highest Min % first; Min % <= pct and (Max % blank or pct <= Max %)
const slabFor = (slabs, pct) => slabs.slice().sort((a, b) => (Number(b.min_pct) || 0) - (Number(a.min_pct) || 0))
  .find((s) => pct >= Number(s.min_pct) && (s.max_pct === null || s.max_pct === undefined || pct <= Number(s.max_pct))) || null;

const base = () => ({ amount: 0, base_value: null, actual_value: 0, achievement_pct: null, slab_label: null, detail: "", reward: null, no_target: false, reason: null, steps: [] });
const noTarget = (out, what) => {
  out.no_target = true;
  out.reason = "NO_TARGET";
  out.detail = what ? `${NO_TARGET}: ${what}` : NO_TARGET;
  out.steps.push(`${out.detail} — incentive Rs 0.`);
  return out;
};
const hasTarget = (t) => t !== null && t !== undefined && Number(t) > 0;

/**
 * @param method one of the 10 prototype method ids
 * @param ctx    { cfg, slabs, milestones, primary:{label,target,actual}, weighted:[{label,target,actual}],
 *                 team:{label,base,actual,members}, count, milestoneValue, unitLabel }
 */
const compute = (method, ctx) => {
  const cfg = ctx.cfg || {};
  const out = base();
  const p = ctx.primary || {};
  switch (method) {
    case "achievement-slab":
    case "target-percentage": {
      out.actual_value = r3(p.actual || 0);
      if (!hasTarget(p.target)) return noTarget(out, p.label);
      out.base_value = r3(p.target);
      out.achievement_pct = pctOf(out.actual_value, out.base_value);
      out.steps.push(`${p.label}: achieved ${out.actual_value} of target ${out.base_value} = ${out.achievement_pct}%`);
      const slab = slabFor(ctx.slabs || [], out.achievement_pct);
      if (slab) {
        out.slab_label = slab.label || `${slab.min_pct}%+`;
        out.amount = cfg.amount_mode === "percent_of_achievement" ? (out.actual_value * Number(slab.amount || 0)) / 100 : Number(slab.amount || 0);
        out.steps.push(cfg.amount_mode === "percent_of_achievement"
          ? `Slab "${out.slab_label}": ${slab.amount}% of ${out.actual_value} = ${r2(out.amount)}`
          : `Slab "${out.slab_label}": fixed ${slab.amount}`);
      } else out.steps.push(`No slab covers ${out.achievement_pct}%.`);
      out.detail = `${p.label} ${out.achievement_pct}%${out.slab_label ? ` · ${out.slab_label}` : ""}`;
      break;
    }
    case "fixed": {
      out.actual_value = r3(p.actual || 0);
      if (!hasTarget(p.target)) return noTarget(out, p.label);
      out.base_value = r3(p.target);
      out.achievement_pct = pctOf(out.actual_value, out.base_value);
      const minPct = Number(cfg.min_achievement_pct === null || cfg.min_achievement_pct === undefined ? 100 : cfg.min_achievement_pct);
      if (out.achievement_pct >= minPct) out.amount = Number(cfg.amount || 0);
      out.steps.push(`${p.label} ${out.achievement_pct}% ${out.achievement_pct >= minPct ? ">=" : "<"} ${minPct}%: ${out.achievement_pct >= minPct ? `fixed ${cfg.amount}` : "no incentive"}`);
      out.detail = `Fixed ₹${Number(cfg.amount || 0).toLocaleString("en-IN")} at ≥ ${minPct}% achievement`;
      break;
    }
    case "percentage": {
      out.actual_value = r3(p.actual || 0);
      if (hasTarget(p.target)) { out.base_value = r3(p.target); out.achievement_pct = pctOf(out.actual_value, out.base_value); }
      out.amount = Math.max(0, (out.actual_value * Number(cfg.rate_pct || 0)) / 100);
      out.steps.push(`${cfg.rate_pct}% of ${out.actual_value} (${p.label}) = ${r2(out.amount)}`);
      out.detail = `${Number(cfg.rate_pct || 0)}% of ${p.label}`;
      break;
    }
    case "points": {
      out.actual_value = r3(p.actual || 0);
      if (!hasTarget(p.target)) return noTarget(out, p.label);
      out.base_value = r3(p.target);
      out.achievement_pct = pctOf(out.actual_value, out.base_value);
      const step = Number(cfg.point_step || 10);
      const rate = Number(cfg.points_rate || 0);
      const points = Math.floor(out.achievement_pct / step);
      out.amount = r2(points * rate);
      out.steps.push(`${out.achievement_pct}% / ${step}% per point = ${points} point(s) × ${rate} = ${out.amount}`);
      out.detail = `${points} point(s) (1 per ${step}%) × ₹${rate.toFixed(2)}`;
      break;
    }
    case "progressive-slab": {
      out.actual_value = r3(p.actual || 0);
      if (!hasTarget(p.target)) return noTarget(out, p.label);
      out.base_value = r3(p.target);
      out.achievement_pct = pctOf(out.actual_value, out.base_value);
      const slabs = (ctx.slabs || []).slice().sort((a, b) => (Number(a.min_pct) || 0) - (Number(b.min_pct) || 0));
      let total = 0;
      const bands = [];
      for (const s of slabs) {
        const lo = Number(s.min_pct) || 0;
        const hi = s.max_pct === null || s.max_pct === undefined ? out.achievement_pct : Math.min(Number(s.max_pct), out.achievement_pct);
        const span = hi - lo;
        if (span > 0) {
          const bandAmt = (out.base_value * (span / 100) * (Number(s.amount) || 0)) / 100;
          total += bandAmt;
          bands.push(`₹${Math.round(bandAmt).toLocaleString("en-IN")} @ ${lo}–${s.max_pct === null || s.max_pct === undefined ? "∞" : s.max_pct}% × ${s.amount}%`);
          out.steps.push(`Band ${lo}-${s.max_pct === null || s.max_pct === undefined ? "open" : s.max_pct}%: ${out.base_value} × ${r2(span)}% × ${s.amount}% = ${r2(bandAmt)}`);
        }
      }
      out.amount = r2(total);
      out.detail = `Progressive: ${bands.join(" + ") || "no bands crossed"}`;
      break;
    }
    case "per-unit": {
      out.actual_value = r3(ctx.count || 0);
      out.amount = out.actual_value * Number(cfg.rate || 0);
      out.steps.push(`${out.actual_value} ${ctx.unitLabel || "unit(s)"} × ${cfg.rate} = ${r2(out.amount)}`);
      out.detail = `${out.actual_value} ${ctx.unitLabel || "unit(s)"}`;
      break;
    }
    case "milestone": {
      const v = r3(ctx.milestoneValue || 0);
      out.actual_value = v;
      const ms = (ctx.milestones || []).slice().sort((a, b) => Number(a.milestone_value || 0) - Number(b.milestone_value || 0)).filter((m) => v >= Number(m.milestone_value || 0));
      const top = ms[ms.length - 1];
      if (cfg.milestone_mode === "cumulative") {
        out.amount = ms.reduce((a, m) => a + Number(m.amount || 0), 0);
        out.reward = ms.length ? ms.map((m) => m.reward_label || m.label).filter(Boolean).join(" + ") || null : null;
        out.detail = `${ms.length} milestone(s) crossed (cumulative)`;
      } else if (top) {
        out.amount = Number(top.amount || 0);
        out.reward = top.reward_label || top.label || null;
        out.slab_label = top.label || top.reward_label || `${top.milestone_value}`;
        out.detail = `Highest milestone: ${out.slab_label}`;
      } else out.detail = "No milestone crossed";
      out.steps.push(`Basis ${v}: ${out.detail} = ${r2(out.amount)}`);
      break;
    }
    case "weighted": {
      const parts = ctx.weighted || [];
      const missing = parts.filter((w) => !hasTarget(w.target)).map((w) => w.label);
      if (missing.length) return noTarget(out, missing.join(", "));
      let sum = 0;
      let wsum = 0;
      const labels = [];
      for (const w of parts) {
        const p2 = Math.min(100, (Number(w.actual || 0) / Number(w.target)) * 100);
        sum += p2 * Number(w.weight || 0);
        wsum += Number(w.weight || 0);
        labels.push(`${w.label} ${Math.round(p2)}% × ${w.weight}`);
        out.steps.push(`${w.label}: ${r3(w.actual)} of ${r3(w.target)} = ${r2(p2)}% (capped at 100) × weight ${w.weight}`);
      }
      out.achievement_pct = wsum ? r2(sum / wsum) : 0;
      out.base_value = wsum;
      out.actual_value = Math.round(sum);
      out.steps.push(`Weighted achievement = ${out.achievement_pct}%`);
      const slab = slabFor(ctx.slabs || [], out.achievement_pct);
      if (slab) {
        out.slab_label = slab.label || `${slab.min_pct}%+`;
        out.amount = cfg.amount_mode === "percent_of_achievement" ? (Number(slab.amount || 0) * sum) / 100 : Number(slab.amount || 0);
        out.steps.push(cfg.amount_mode === "percent_of_achievement" ? `Slab "${out.slab_label}": ${slab.amount} × ${r2(sum)} / 100 = ${r2(out.amount)}` : `Slab "${out.slab_label}": fixed ${slab.amount}`);
      } else out.steps.push(`No slab covers ${out.achievement_pct}%.`);
      out.detail = labels.join(" · ") || "no weights configured";
      break;
    }
    case "team": {
      const t = ctx.team || {};
      out.base_value = r3(t.base || 0);
      out.actual_value = r3(t.actual || 0);
      if (!hasTarget(t.base)) { out.base_value = null; return noTarget(out, `${t.label} (team)`); }
      out.achievement_pct = pctOf(out.actual_value, out.base_value);
      out.steps.push(`Team (${t.members} report(s)) ${t.label}: ${out.actual_value} of ${out.base_value} = ${out.achievement_pct}%`);
      const slab = slabFor(ctx.slabs || [], out.achievement_pct);
      if (slab) { out.slab_label = slab.label || `${slab.min_pct}%+`; out.amount = Number(slab.amount || 0); out.steps.push(`Slab "${out.slab_label}": fixed ${slab.amount}`); } else out.steps.push(`No slab covers ${out.achievement_pct}%.`);
      out.detail = `${t.members} direct+indirect report(s) · ${t.label}`;
      break;
    }
    default:
      out.detail = `unknown method ${method}`;
  }
  out.amount = r2(Math.max(0, out.amount));
  return out;
};

module.exports = { compute, slabFor, NO_TARGET };

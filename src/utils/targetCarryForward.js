// utils/targetCarryForward.js — NEW (Target Management, Dec 2026)
// Pure calculation helpers (no database) for:
//  - the monthly breakdown of a multi-month target (QUARTERLY / HALF_YEARLY / YEARLY)
//  - carry forward of an unachieved amount to the NEXT month only
//    (shortfall only; over-achievement is never carried; nothing is carried past the last month)
//  - period status (NOT_STARTED / ON_TRACK / BEHIND / ACHIEVED / MISSED)
//
// The original target row (employee_targets.target_amount) is never changed here.
// Month plans: an unedited month = equal share of the original amount; an edited month uses
// its stored amount (employee_target_months). Year totals = SUM of the planned months and the
// actual achievement over the whole period; carried amounts are never added to the totals.

const DURATION_MONTHS = { MONTHLY: 1, QUARTERLY: 3, HALF_YEARLY: 6, YEARLY: 12 };
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const isMultiMonth = (durationType) => (DURATION_MONTHS[durationType] || 1) > 1;
const isCountType = (targetType) => targetType === "NEW_DISTRIBUTOR";
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// "YYYY-MM-DD" + n months (same rule as calculateEndDate in empTarget.controller)
const ymd = (d) => d.toISOString().slice(0, 10);
const parts = (s) => String(s).slice(0, 10).split("-").map(Number);
const addMonths = (start, n) => { const [y, m, d] = parts(start); return ymd(new Date(Date.UTC(y, m - 1 + n, d))); };
const addDays = (date, n) => { const [y, m, d] = parts(date); return ymd(new Date(Date.UTC(y, m - 1, d + n))); };

// Month slices of a target period. Slice i runs from start + i months to the day before
// start + (i + 1) months, so slices tile the period exactly (no day counted twice).
// The last slice is cut at the target's end_date.
function buildSlices(startDate, endDate, durationType) {
  const n = DURATION_MONTHS[durationType] || 1;
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const s = addMonths(startDate, i);
    let e = addDays(addMonths(startDate, i + 1), -1);
    if (endDate && e > String(endDate).slice(0, 10)) e = String(endDate).slice(0, 10);
    if (endDate && s > String(endDate).slice(0, 10)) break;
    const [y, m] = parts(s);
    out.push({ month_no: i + 1, start_date: s, end_date: e, label: `${MONTH_NAMES[m - 1]} ${y}` });
  }
  return out;
}

// Equal split of the original amount.
//  money  -> 2 decimals, the rounding difference goes to the last month
//  counts -> whole numbers, the remainder is spread one per month from the last month back
function defaultSplit(total, n, isCount) {
  const t = Number(total) || 0;
  if (n <= 0) return [];
  if (isCount) {
    const whole = Math.round(t);
    const base = Math.floor(whole / n);
    const rem = whole - base * n;
    return Array.from({ length: n }, (_, i) => base + (i >= n - rem ? 1 : 0));
  }
  const base = Math.floor((t / n) * 100) / 100;
  const list = Array.from({ length: n }, () => base);
  list[n - 1] = round2(t - base * (n - 1));
  return list;
}

// slices + original amount + overrides (Map month_no -> amount) -> planned months
function buildPlan(slices, originalAmount, overrides, isCount) {
  const split = defaultSplit(originalAmount, slices.length, isCount);
  return slices.map((s, i) => {
    const has = overrides && overrides.has(s.month_no);
    return {
      ...s,
      default_amount: split[i],
      planned_amount: has ? Number(overrides.get(s.month_no)) : split[i],
      is_edited: Boolean(has)
    };
  });
}

// month state for "today" (YYYY-MM-DD)
const periodState = (start, end, today) =>
  today < start ? "UPCOMING" : today > end ? "ENDED" : "RUNNING";

// Days of [start, end] passed by today (inclusive), 0..1
function elapsedShare(start, end, today) {
  if (today < start) return 0;
  if (today >= end) return 1;
  const ms = (a) => Date.UTC(...(([y, m, d]) => [y, m - 1, d])(parts(a)));
  const total = (ms(end) - ms(start)) / 86400000 + 1;
  const done = (ms(today) - ms(start)) / 86400000 + 1;
  return Math.min(Math.max(done / total, 0), 1);
}

// Status chip for a target (or a month): compare achievement with the time passed.
function statusFor({ target, achieved, start, end, today }) {
  const state = periodState(start, end, today);
  if (state === "UPCOMING") return "NOT_STARTED";
  if (Number(target) > 0 && Number(achieved) >= Number(target)) return "ACHIEVED";
  if (!(Number(target) > 0)) return state === "ENDED" ? "ACHIEVED" : "ON_TRACK";
  if (state === "ENDED") return "MISSED";
  const share = elapsedShare(start, end, today);
  return Number(achieved) / Number(target) >= share ? "ON_TRACK" : "BEHIND";
}

const pct = (a, t) => (Number(t) > 0 ? round2((Number(a) / Number(t)) * 100) : 0);

// planned months + achievedByMonth (Map month_no -> achieved; only months that have begun)
// -> months with carry forward, plus totals.
//   carried_in(1) = 0
//   effective      = planned + carried_in
//   pending        = max(effective - achieved, 0)
//   carry_out      = pending, only when the month has ENDED and it is not the last month
//   carried_in(m+1)= carry_out(m)              (next month only; excess never carried)
function computeMonths(plan, achievedByMonth, today, isCount) {
  const months = [];
  let carryIn = 0;
  plan.forEach((p, i) => {
    const state = periodState(p.start_date, p.end_date, today);
    const achieved = state === "UPCOMING" ? 0 : Number(achievedByMonth.get(p.month_no) || 0);
    const effective = round2(p.planned_amount + carryIn);
    const pending = round2(Math.max(effective - achieved, 0));
    const isLast = i === plan.length - 1;
    const carryOut = state === "ENDED" && !isLast ? pending : 0;
    months.push({
      ...p,
      state,
      carried_in: round2(carryIn),
      effective_target: effective,
      achieved_amount: achieved,
      pending_amount: pending,
      carry_out: round2(carryOut),
      unachieved_at_end: state === "ENDED" && isLast ? pending : 0,
      achievement_percent: pct(achieved, effective),
      status: statusFor({ target: effective, achieved, start: p.start_date, end: p.end_date, today })
    });
    carryIn = carryOut;
  });

  const plannedTotal = round2(plan.reduce((s, p) => s + Number(p.planned_amount || 0), 0));
  return { months, plannedTotal, isCount: Boolean(isCount) };
}

// Fields added to a multi-month target item. achievedTotal = the existing whole-period
// achievement (months tile the period, so it equals the sum of the months).
function planSummary({ months, plannedTotal }, originalAmount, achievedTotal, today, start, end) {
  const current = months.find((m) => m.state === "RUNNING") || null;
  const edited = months.some((m) => m.is_edited);
  return {
    plan: {
      original_amount: Number(originalAmount) || 0,
      planned_total: plannedTotal,
      plan_edited: edited,
      plan_differs: edited && round2(plannedTotal) !== round2(originalAmount),
      total_pending: round2(Math.max(plannedTotal - achievedTotal, 0)),
      total_achievement_percent: pct(achievedTotal, plannedTotal),
      months_count: months.length,
      months_ended: months.filter((m) => m.state === "ENDED").length
    },
    current_month: current
      ? {
          month_no: current.month_no,
          label: current.label,
          start_date: current.start_date,
          end_date: current.end_date,
          planned_amount: current.planned_amount,
          carried_in: current.carried_in,
          effective_target: current.effective_target,
          achieved_amount: current.achieved_amount,
          pending_amount: current.pending_amount,
          achievement_percent: current.achievement_percent,
          status: current.status
        }
      : null,
    carried_forward: current ? current.carried_in : 0,
    effective_target: current ? current.effective_target : plannedTotal,
    effective_pending: current ? current.pending_amount : round2(Math.max(plannedTotal - achievedTotal, 0)),
    period_state: periodState(start, end, today),
    status: statusFor({ target: plannedTotal, achieved: achievedTotal, start, end, today })
  };
}

// Separate MONTHLY targets: chain = the employee's earlier MONTHLY targets of the same type,
// each ending the day before the next one starts, oldest first, each with its achievement.
// Returns the amount carried into the target that follows the chain.
function carryFromChain(chain, today) {
  let carry = 0;
  chain.forEach((t) => {
    const effective = Number(t.target_amount) + carry;
    const ended = String(t.end_date).slice(0, 10) < today;
    carry = ended ? round2(Math.max(effective - Number(t.achieved_amount || 0), 0)) : 0;
  });
  return carry;
}

// Fields added to a MONTHLY target item
function monthlySummary(item, carriedIn, today) {
  const effective = round2(Number(item.target_amount) + carriedIn);
  const achieved = Number(item.achieved_amount) || 0;
  return {
    carried_forward: round2(carriedIn),
    effective_target: effective,
    effective_pending: round2(Math.max(effective - achieved, 0)),
    period_state: periodState(item.start_date, item.end_date, today),
    status: statusFor({ target: effective, achieved, start: item.start_date, end: item.end_date, today })
  };
}

module.exports = {
  DURATION_MONTHS, isMultiMonth, isCountType, round2, addDays, addMonths,
  buildSlices, defaultSplit, buildPlan, periodState, elapsedShare, statusFor,
  computeMonths, planSummary, carryFromChain, monthlySummary
};

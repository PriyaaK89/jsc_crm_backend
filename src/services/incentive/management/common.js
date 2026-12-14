// services/incentive/management/common.js — NEW (Incentive Management, Dec 2026)
// Small shared helpers: transactions, validation, rounding, periods by frequency.
const db = require("../../../config/db");
const P = require("../periodService");
const settingsService = require("../settingsService");
const { bad } = require("../incentiveError");

const r2 = (x) => Math.round((Number(x) + Number.EPSILON) * 100) / 100;
const r3 = (x) => Math.round((Number(x) + Number.EPSILON) * 1000) / 1000;
const n = (v) => (v === null || v === undefined || v === "" ? null : Number(v));

// one database transaction; the module switch is checked inside it (changes stop when off)
const withTx = async (fn, { checkEnabled = true } = {}) => {
  if (checkEnabled) await settingsService.assertEnabled();
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    if (checkEnabled) await settingsService.assertEnabled(conn);
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
};

const text = (v, name, { min = 0, max = 255, required = false } = {}) => {
  const s = String(v === undefined || v === null ? "" : v).trim();
  if ((required || min > 0) && s.length < Math.max(min, 1)) throw bad(min > 1 ? `${name} is required (at least ${min} characters).` : `${name} is required.`);
  if (s.length > max) throw bad(`${name} is too long (max ${max} characters).`);
  return s || null;
};
const money = (v, name, { allowNull = true, min = 0, allowNegative = false } = {}) => {
  if (v === undefined || v === null || v === "") { if (allowNull) return null; throw bad(`${name} is required.`); }
  const x = Number(v);
  if (!Number.isFinite(x)) throw bad(`${name} must be a number.`);
  if (!allowNegative && x < min) throw bad(`${name} must be at least ${min}.`);
  return r2(x);
};
const posInt = (v, name) => {
  const x = Number(v);
  if (!Number.isInteger(x) || x <= 0) throw bad(`${name} must be a valid id.`);
  return x;
};
const date = (v, name, { allowNull = true } = {}) => {
  if (v === undefined || v === null || v === "") { if (allowNull) return null; throw bad(`${name} is required.`); }
  const s = String(v).slice(0, 10);
  if (!P.isDate(s)) throw bad(`${name} must be a date (YYYY-MM-DD).`);
  return s;
};
const idList = (v, name) => {
  if (v === undefined || v === null || v === "") return [];
  const arr = Array.isArray(v) ? v : String(v).split(",");
  const out = arr.map(Number);
  if (out.some((x) => !Number.isInteger(x) || x <= 0)) throw bad(`${name} must be a list of ids.`);
  return [...new Set(out)];
};

// ---- periods by frequency (decision 10 / 42) ---------------------------------------------
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (x) => String(x).padStart(2, "0");
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const MONTH_RE = /^(\d{4})-(\d{2})$/;
const monthKey = (v, name = "Month") => {
  const m = MONTH_RE.exec(String(v || ""));
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) throw bad(`${name} must look like 2026-11.`);
  return `${m[1]}-${m[2]}`;
};
const currentMonth = () => P.todayIst().slice(0, 7);
const monthPeriod = (key) => {
  const [y, m] = monthKey(key).split("-").map(Number);
  return { key: `${y}-${pad(m)}`, start: `${y}-${pad(m)}-01`, end: `${y}-${pad(m)}-${pad(lastDay(y, m))}`, label: `${MONTHS[m - 1]} ${y}` };
};
const fyOf = (y, m) => (m >= 4 ? y : y - 1);
const fyLabel = (fy) => `${fy}-${String(fy + 1).slice(2)}`;
const quarterPeriod = (y, m) => {
  const fy = fyOf(y, m);
  const q = m >= 4 ? Math.floor((m - 4) / 3) + 1 : 4;
  const sm = [4, 7, 10, 1][q - 1];
  const yy = q === 4 ? fy + 1 : fy;
  const em = sm + 2;
  return { key: `${fy}-Q${q}`, start: `${yy}-${pad(sm)}-01`, end: `${yy}-${pad(em)}-${pad(lastDay(yy, em))}`, label: `Q${q} FY ${fyLabel(fy)} (${MONTHS[sm - 1]}-${MONTHS[em - 1]} ${yy})` };
};
const yearPeriod = (y, m) => {
  const fy = fyOf(y, m);
  return { key: `FY${fy}`, start: `${fy}-04-01`, end: `${fy + 1}-03-31`, label: `FY ${fyLabel(fy)}` };
};

/**
 * The period a Incentive Management scheme is calculated for, from the month the user picked (or a date in it).
 * Monthly -> that month; Quarterly -> the FY quarter containing it; Yearly -> the FY;
 * Seasonal / One-Time -> the scheme's own start..end dates (decision 15).
 */
const periodForScheme = (scheme, refMonthOrDate) => {
  const ref = String(refMonthOrDate || currentMonth());
  const [y, m] = ref.slice(0, 7).split("-").map(Number);
  let p;
  switch (scheme.frequency) {
    case "MONTHLY": p = monthPeriod(ref.slice(0, 7)); break;
    case "QUARTERLY": p = quarterPeriod(y, m); break;
    case "YEARLY": p = yearPeriod(y, m); break;
    case "SEASONAL":
    case "ONE_TIME":
      if (!scheme.valid_to) throw bad(`${scheme.name}: a ${scheme.frequency === "SEASONAL" ? "seasonal" : "one-time"} scheme needs an end date.`);
      p = { key: `${scheme.valid_from}_${scheme.valid_to}`, start: scheme.valid_from, end: scheme.valid_to, label: scheme.season_label || `${scheme.valid_from} → ${scheme.valid_to}` };
      break;
    default:
      throw bad(`${scheme.name}: frequency ${scheme.frequency || "—"} cannot be calculated (Daily and Weekly are disabled).`);
  }
  if (!P.overlaps(p.start, p.end, scheme.valid_from, scheme.valid_to)) {
    throw bad(`${scheme.name}: ${p.label} is outside the scheme dates (${scheme.valid_from} to ${scheme.valid_to || "open"}).`);
  }
  return { ...p, closed: p.end < P.todayIst() };
};

// periods offered when entering a scheme target: from the scheme start, up to its end or
// 12 months ahead of today when open (newest first, max 36)
const periodsForScheme = (scheme, limit = 36) => {
  if (["SEASONAL", "ONE_TIME"].includes(scheme.frequency)) return scheme.valid_to ? [periodForScheme(scheme, scheme.valid_from)] : [];
  if (!["MONTHLY", "QUARTERLY", "YEARLY"].includes(scheme.frequency)) return [];
  const today = P.todayIst();
  const [ty, tm] = today.split("-").map(Number);
  const ahead = new Date(Date.UTC(ty, tm - 1 + 12, 1)).toISOString().slice(0, 10);
  const last = scheme.valid_to && scheme.valid_to < ahead ? scheme.valid_to : ahead;
  const out = [];
  let [y, m] = scheme.valid_from.split("-").map(Number);
  for (let i = 0; i < 400 && out.length < 400; i += 1) {
    const ref = `${y}-${pad(m)}`;
    if (`${ref}-01` > last) break;
    const p = periodForScheme(scheme, ref);
    if (!out.some((o) => o.key === p.key)) out.push(p);
    m += 1; if (m === 13) { m = 1; y += 1; }
  }
  return out.reverse().slice(0, limit);
};

// whole months between two dates (Dashboard trend, Budget)
const monthsBack = (key, count) => {
  const [y, m] = monthKey(key).split("-").map(Number);
  const out = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    out.push(`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`);
  }
  return out;
};

// days between a DATETIME/ISO value and now (approval pending-days highlight, decision 32)
const daysSince = (v) => {
  if (!v) return null;
  const t = Date.parse(String(v).replace(" ", "T"));
  if (!Number.isFinite(t)) return null;
  return Math.floor((Date.now() - t) / 86400000);
};

module.exports = {
  r2, r3, n, withTx, text, money, posInt, date, idList, monthKey, currentMonth, monthPeriod, quarterPeriod,
  yearPeriod, periodForScheme, periodsForScheme, monthsBack, daysSince, fyLabel, fyOf,
};

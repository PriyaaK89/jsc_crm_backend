// services/incentive/periodService.js — NEW (Incentive Management, Release 1, Dec 2026)
// Incentive periods as IST calendar dates (decision B7):
//   MONTHLY         key "2026-11"      -> 2026-11-01 .. 2026-11-30
//   QUARTERLY       key "2026-Q3"      -> financial-year quarter: Q1 Apr-Jun, Q2 Jul-Sep, Q3 Oct-Dec, Q4 Jan-Mar
//                                         (the year is the financial year's starting year: 2026-Q4 = Jan-Mar 2027)
//   FINANCIAL_YEAR  key "FY2026"       -> 2026-04-01 .. 2027-03-31
//   CROP_SEASON / CUSTOM  period_id   -> a row of incentive_scheme_periods (own start/end dates;
//                                         ABS season dates are booking windows and are not used)
// Plus helpers to compare TIMESTAMP columns (visits.created_at, ledgers.created_at) against IST
// day boundaries whatever the MySQL session time zone is (the pool sets none).
const { bad } = require("./incentiveError");
const { IST_OFFSET_MINUTES } = require("./incentiveConstants");

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n) => String(n).padStart(2, "0");
const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m = 1..12
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const isDate = (s) => {
  if (typeof s !== "string" || !DATE_RE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  return m >= 1 && m <= 12 && d >= 1 && d <= lastDay(y, m);
};

// today's date in India
const todayIst = (now = new Date()) => {
  const t = new Date(now.getTime() + IST_OFFSET_MINUTES * 60000);
  return iso(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
};

const fyLabel = (startYear) => `${startYear}-${String(startYear + 1).slice(2)}`;

const monthly = (key) => {
  const m = /^(\d{4})-(\d{2})$/.exec(String(key || ""));
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) throw bad("Monthly period must look like 2026-11.");
  const y = Number(m[1]); const mo = Number(m[2]);
  return { key: `${y}-${pad(mo)}`, start: iso(y, mo, 1), end: iso(y, mo, lastDay(y, mo)), label: `${MONTHS[mo - 1]} ${y}` };
};

const quarterly = (key) => {
  const m = /^(\d{4})-Q([1-4])$/.exec(String(key || ""));
  if (!m) throw bad("Quarterly period must look like 2026-Q3 (financial-year quarter).");
  const fy = Number(m[1]); const q = Number(m[2]);
  const startMonth = [4, 7, 10, 1][q - 1];
  const y = q === 4 ? fy + 1 : fy;
  const endMonth = startMonth + 2;
  return {
    key: `${fy}-Q${q}`, start: iso(y, startMonth, 1), end: iso(y, endMonth, lastDay(y, endMonth)),
    label: `Q${q} FY ${fyLabel(fy)} (${MONTHS[startMonth - 1]}-${MONTHS[endMonth - 1]} ${y})`,
  };
};

const financialYear = (key) => {
  const m = /^FY(\d{4})$/.exec(String(key || ""));
  if (!m) throw bad("Financial-year period must look like FY2026 (April 2026 to March 2027).");
  const fy = Number(m[1]);
  return { key: `FY${fy}`, start: iso(fy, 4, 1), end: iso(fy + 1, 3, 31), label: `FY ${fyLabel(fy)}` };
};

// overlap test on ISO dates (string compare is safe for YYYY-MM-DD)
const overlaps = (aStart, aEnd, bStart, bEnd) => aStart <= (bEnd || "9999-12-31") && (aEnd || "9999-12-31") >= bStart;

/**
 * Resolve the period a calculation is for.
 * @param scheme  { period_type, valid_from, valid_to }
 * @param ref     { period_key } for MONTHLY / QUARTERLY / FINANCIAL_YEAR, { period_id } for the others
 * @param defined rows of incentive_scheme_periods for this scheme
 */
const resolvePeriod = (scheme, ref, defined = []) => {
  let p;
  switch (scheme.period_type) {
    case "MONTHLY": p = monthly(ref.period_key); break;
    case "QUARTERLY": p = quarterly(ref.period_key); break;
    case "FINANCIAL_YEAR": p = financialYear(ref.period_key); break;
    case "CROP_SEASON":
    case "CUSTOM": {
      const row = defined.find((r) => Number(r.id) === Number(ref.period_id));
      if (!row) throw bad("Choose one of the periods defined for this scheme.");
      p = { key: `P${row.id}`, start: row.start_date, end: row.end_date, label: row.label, period_id: Number(row.id) };
      break;
    }
    default: throw bad("Unknown period type.");
  }
  if (!overlaps(p.start, p.end, scheme.valid_from, scheme.valid_to)) {
    throw bad(`${p.label} is outside the scheme's validity (${scheme.valid_from} to ${scheme.valid_to || "open"}).`);
  }
  return { ...p, closed: p.end < todayIst() };
};

// periods a user can pick: from the scheme start up to the current period (newest first)
const listPeriods = (scheme, defined = [], limit = 24) => {
  const today = todayIst();
  const last = scheme.valid_to && scheme.valid_to < today ? scheme.valid_to : today;
  const out = [];
  if (scheme.period_type === "CROP_SEASON" || scheme.period_type === "CUSTOM") {
    defined.slice().sort((a, b) => (a.start_date < b.start_date ? 1 : -1))
      .forEach((r) => out.push({ period_id: Number(r.id), key: `P${r.id}`, start: r.start_date, end: r.end_date, label: r.label, closed: r.end_date < today }));
    return out.slice(0, limit);
  }
  let [y, m] = last.split("-").map(Number);
  for (let i = 0; i < 200 && out.length < limit; i += 1) {
    let p;
    if (scheme.period_type === "MONTHLY") {
      p = monthly(`${y}-${pad(m)}`);
      m -= 1; if (m === 0) { m = 12; y -= 1; }
    } else if (scheme.period_type === "QUARTERLY") {
      const fy = m >= 4 ? y : y - 1;
      const q = m >= 4 ? Math.floor((m - 4) / 3) + 1 : 4;
      p = quarterly(`${fy}-Q${q}`);
      const prev = new Date(Date.UTC(Number(p.start.slice(0, 4)), Number(p.start.slice(5, 7)) - 2, 1));
      y = prev.getUTCFullYear(); m = prev.getUTCMonth() + 1;
    } else {
      const fy = m >= 4 ? y : y - 1;
      p = financialYear(`FY${fy}`);
      y = fy - 1; m = 4;
    }
    if (p.end < scheme.valid_from) break;
    if (!out.some((o) => o.key === p.key)) out.push({ ...p, closed: p.end < today });
  }
  return out;
};

// ---- TIMESTAMP columns vs IST days -------------------------------------------------------
// MySQL returns / compares TIMESTAMP values in the session time zone; the pool sets none.
// sessionOffset = minutes the session clock is ahead of UTC (read once per run).
const sessionOffsetMinutes = async (conn) => {
  const [[row]] = await conn.query("SELECT TIMESTAMPDIFF(MINUTE, UTC_TIMESTAMP(), NOW()) AS off");
  return Math.round(Number(row.off) / 15) * 15;
};
const fmtUtcMs = (ms) => {
  const d = new Date(ms);
  return `${iso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
};
// IST midnight at the start of `date`, written in session time
const istDayStartInSession = (date, sessionOffset) => {
  const [y, m, d] = date.split("-").map(Number);
  return fmtUtcMs(Date.UTC(y, m - 1, d) - IST_OFFSET_MINUTES * 60000 + sessionOffset * 60000);
};
// IST midnight after `date` (exclusive end)
const istDayEndInSession = (date, sessionOffset) => {
  const [y, m, d] = date.split("-").map(Number);
  return fmtUtcMs(Date.UTC(y, m - 1, d + 1) - IST_OFFSET_MINUTES * 60000 + sessionOffset * 60000);
};
// a session-time "YYYY-MM-DD HH:MM:SS" -> its IST calendar date
const sessionTsToIstDate = (value, sessionOffset) => {
  const s = String(value).replace("T", " ").slice(0, 19);
  const [dp, tp = "00:00:00"] = s.split(" ");
  const [y, m, d] = dp.split("-").map(Number);
  const [hh, mm, ss] = tp.split(":").map(Number);
  const ms = Date.UTC(y, m - 1, d, hh || 0, mm || 0, ss || 0) - sessionOffset * 60000 + IST_OFFSET_MINUTES * 60000;
  return fmtUtcMs(ms).slice(0, 10);
};

module.exports = {
  isDate, todayIst, resolvePeriod, listPeriods, overlaps,
  sessionOffsetMinutes, istDayStartInSession, istDayEndInSession, sessionTsToIstDate,
};

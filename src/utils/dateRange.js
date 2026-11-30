// NEW — custom From / To date filter for the employee history lists (My Order History).
// Reads ?from_date=YYYY-MM-DD&to_date=YYYY-MM-DD. Both or neither must be given.
//   returns null                  -> no custom range (existing filters apply)
//   returns { from, to }          -> valid range, from <= to
//   throws  DateRangeError (400)  -> invalid input, with a message for the user
class DateRangeError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
    this.code = "INVALID_DATE_RANGE";
  }
}

const MAX_RANGE_DAYS = 366;

const isValidYmd = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

const parseDateRange = (query = {}) => {
  const from = String(query.from_date ?? "").trim();
  const to = String(query.to_date ?? "").trim();
  if (!from && !to) return null;
  if (!from || !to) throw new DateRangeError("Please select both From Date and To Date");
  if (!isValidYmd(from) || !isValidYmd(to)) throw new DateRangeError("Dates must be in YYYY-MM-DD format");
  if (from > to) throw new DateRangeError("From Date cannot be after To Date");
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 + 1;
  if (days > MAX_RANGE_DAYS) throw new DateRangeError(`Please select a range of at most ${MAX_RANGE_DAYS} days`);
  return { from, to };
};

module.exports = { parseDateRange, DateRangeError, isValidYmd, MAX_RANGE_DAYS };

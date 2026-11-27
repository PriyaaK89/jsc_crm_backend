// Additional Discount (ADR): controller helpers (same response shape as Business Plan / ABS:
// { success, message, data }). Validation primitives come from the Business Plan helpers.
const H = require("../business-plan/bpHelpers");

const { HttpError, ok } = H;

const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof HttpError) {
      const body = { success: false, message: err.message };
      if (err.data !== undefined) body.data = err.data;
      return res.status(err.status).json(body);
    }
    console.error("ADDITIONAL DISCOUNT ERROR:", err);
    return res.status(500).json({ success: false, message: "Something went wrong" });
  }
};

const page = (q) => {
  const p = Number(q.page);
  const l = Number(q.limit);
  return {
    page: Number.isInteger(p) && p > 0 ? p : 1,
    limit: Number.isInteger(l) && l > 0 ? Math.min(l, 100) : 20,
  };
};

const reqId = (req, key = "id") => H.toId(req.params[key], "request id");

// common list / report filters from the query string
const filters = (q) => ({
  search: H.text(q.search, "Search", { max: 100 }) || undefined,
  date_from: H.date(q.date_from, "From date") || undefined,
  date_to: H.date(q.date_to, "To date") || undefined,
  party_ledger_id: H.optId(q.party_ledger_id, "party") || undefined,
  requested_by: H.optId(q.requested_by, "employee") || undefined,
  stock_item_id: H.optId(q.stock_item_id, "product") || undefined,
  state: H.text(q.state, "State", { max: 100 }) || undefined,
  sort: q.sort ? String(q.sort) : undefined,
  dir: q.dir ? String(q.dir) : undefined,
});

module.exports = { ...H, HttpError, ok, wrap, page, reqId, filters };

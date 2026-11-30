// NEW — APK "My Order History": Credit Note tab and Requested Orders tab.
// The employee always comes from the login token; nobody can read another
// employee's history through these endpoints.
const History = require("../models/myHistory.model");
const { parseDateRange, DateRangeError } = require("../utils/dateRange");

const paging = (q) => {
  const page = Math.max(parseInt(q.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 20, 1), 100);
  return { page, limit, offset: (page - 1) * limit };
};

// GET /my-credit-notes?from_date&to_date&page&limit
exports.getMyCreditNoteHistory = async (req, res) => {
  try {
    let range = null;
    try {
      range = parseDateRange(req.query);
    } catch (e) {
      if (e instanceof DateRangeError) {
        return res.status(400).json({ success: false, message: e.message, code: e.code });
      }
      throw e;
    }
    const { page, limit, offset } = paging(req.query);
    const result = await History.getEmployeeCreditNoteHistory(req.user.id, range, limit, offset);
    return res.json({
      success: true,
      data: {
        stats: result.stats,
        from_date: range ? range.from : null,
        to_date: range ? range.to : null,
        credit_notes: result.rows,
        pagination: { page, limit, total: result.total, total_pages: Math.ceil(result.total / limit) },
      },
    });
  } catch (err) {
    console.error("getMyCreditNoteHistory error:", err);
    return res.status(500).json({ success: false, message: "Failed to fetch credit note history" });
  }
};

// GET /my-requested-orders?type=SALES|RECEIPT|CREDIT_NOTE&page&limit
exports.getMyRequestedOrders = async (req, res) => {
  try {
    const rawType = String(req.query.type || "").toUpperCase().trim();
    if (rawType && rawType !== "ALL" && !History.REQUEST_TYPES.includes(rawType)) {
      return res.status(400).json({ success: false, message: "Invalid type" });
    }
    const { page, limit, offset } = paging(req.query);
    const result = await History.getEmployeeRequestedOrders(req.user.id, {
      type: rawType && rawType !== "ALL" ? rawType : null,
      limit,
      offset,
    });
    return res.json({
      success: true,
      data: {
        counts: result.counts,
        requests: result.items,
        pagination: { page, limit, total: result.total, total_pages: Math.ceil(result.total / limit) },
      },
    });
  } catch (err) {
    console.error("getMyRequestedOrders error:", err);
    return res.status(500).json({ success: false, message: "Failed to fetch requested orders" });
  }
};

// Additional Discount (ADR): dashboard, reports, utilization, party history, and the
// look-ups the Sales screens use (eligible approved lines, ADR lines of a posted sale).
const db = require("../../config/db");
const X = require("./adrHelpers");
const R = require("../../models/additional-discount/adrReport.model");
const A = require("../../services/additional-discount/adrAccess");
const SI = require("../../services/additional-discount/adrSalesIntegration");
const { CODES } = require("../../services/additional-discount/adrConstants");

const { HttpError, ok, wrap } = X;

exports.dashboard = wrap(async (req, res) => {
  const scope = A.scopeSql(await A.listScope(req));
  const f = X.filters(req.query);
  ok(res, await R.dashboard(scope, f));
});

// reports: VIEW_ADDITIONAL_DISCOUNT_REPORTS (Admin / Super Admin always) — company-wide
const assertReports = async (req) => {
  const acc = await A.access(req);
  if (!A.has(acc, CODES.REPORTS)) throw new HttpError(403, "You do not have permission to view additional discount reports");
};

exports.reportList = wrap(async (req, res) => {
  await assertReports(req);
  ok(res, Object.entries(R.REPORTS).map(([key, label]) => ({ key, label })));
});

exports.report = wrap(async (req, res) => {
  await assertReports(req);
  const key = String(req.params.key || "");
  if (!R.REPORTS[key]) throw new HttpError(404, "Report not found");
  const data = await R.report(key, { sql: "1=1", params: [] }, X.filters(req.query));
  ok(res, { key, title: R.REPORTS[key], filters: X.filters(req.query), ...data });
});

// utilization list: own scope (reports permission = company-wide)
exports.utilization = wrap(async (req, res) => {
  const acc = await A.access(req);
  const scope = A.has(acc, CODES.REPORTS) ? { sql: "1=1", params: [] } : A.scopeSql(await A.listScope(req));
  const f = { ...X.filters(req.query), ...X.page(req.query), only_open: String(req.query.only_open || "") === "1" };
  const out = await R.utilization(scope, f);
  res.status(200).json({ success: true, message: "OK", data: out.rows, pagination: out.pagination });
});

exports.partyHistory = wrap(async (req, res) => {
  const partyId = X.toId(req.params.ledgerId, "party");
  const acc = await A.access(req);
  const scope = acc.isAdmin || A.has(acc, CODES.VIEW_ALL) || A.has(acc, CODES.REPORTS) || A.canFinal(acc) ? { sql: "1=1", params: [] } : A.scopeSql(await A.listScope(req));
  ok(res, await R.partyHistory(partyId, scope));
});

// Sales screens (sales order / sales voucher): approved lines this party may use now.
// Any logged-in user creating a sale may ask (the discount belongs to the party, decision 2).
exports.eligible = wrap(async (req, res) => {
  const partyId = X.toId(req.query.party_ledger_id, "party");
  const stockItemId = X.optId(req.query.stock_item_id, "product");
  ok(res, await SI.eligibleLines(db, { partyLedgerId: partyId, stockItemId, date: X.todayIST() }));
});

// ADR lines of a posted sale (invoice view: gross rate / additional discount / net rate)
exports.saleLines = wrap(async (req, res) => {
  const saleId = X.toId(req.params.saleId, "sale");
  ok(res, await R.utilizationOfSale(saleId));
});

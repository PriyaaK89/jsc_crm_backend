// controllers/incentive/incentiveManagement.controller.js — NEW (Incentive Management, Dec 2026)
// HTTP layer only for /incentives/manage/*: reads the request, calls an Incentive Management service, answers
// { success: true, data, message? } (same envelope as Batch 1). Errors go through the Batch 1
// sendIncentiveError (400 / 403 / 404 / 409 / 503, or 500 without internals).
const schemes = require("../../services/incentive/management/scheme.service");
const targets = require("../../services/incentive/management/schemeTarget.service");
const engine = require("../../services/incentive/management/engine");
const calcs = require("../../services/incentive/management/calculation.service");
const finance = require("../../services/incentive/management/finance.service");
const views = require("../../services/incentive/management/views.service");
const reports = require("../../services/incentive/management/reports.service");
const settingsService = require("../../services/incentive/settingsService");
const { sendIncentiveError } = require("../../services/incentive/incentiveError");

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    sendIncentiveError(res, err);
  }
};
const ok = (res, data, message, status = 200) => res.status(status).json({ success: true, ...(message ? { message } : {}), data });

// ---- module / form lists ----
exports.health = handle(async (req, res) => { const s = await settingsService.getSettings(); ok(res, { enabled: s.module_enabled, version: "2.0.0", module: "incentive" }); });
exports.meta = handle(async (req, res) => ok(res, await views.meta(req)));
exports.employees = handle(async (req, res) => ok(res, await views.employees(req, req.query)));
exports.filters = handle(async (req, res) => ok(res, await views.filters(req)));
exports.crops = handle(async (req, res) => ok(res, await views.crops(req)));
exports.products = handle(async (req, res) => ok(res, await views.products(req, req.query)));
exports.targetTypes = handle(async (req, res) => ok(res, await views.targetTypes(req)));
exports.targets = handle(async (req, res) => ok(res, await views.targets(req, req.query)));
exports.dashboard = handle(async (req, res) => ok(res, await views.dashboard(req, req.query)));

// ---- schemes ----
exports.listSchemes = handle(async (req, res) => ok(res, await schemes.listSchemes(req, req.query)));
exports.getScheme = handle(async (req, res) => ok(res, await schemes.getScheme(req, req.params.id)));
exports.createScheme = handle(async (req, res) => { const s = await schemes.createScheme(req); ok(res, s, `Draft scheme created — ${s.code} (publish & activate from Active Schemes)`, 201); });
exports.updateScheme = handle(async (req, res) => { const s = await schemes.updateScheme(req, req.params.id); ok(res, s, `Draft scheme updated — ${s.code}`); });
const life = (action, msg) => handle(async (req, res) => ok(res, await schemes.changeStatus(req, req.params.id, action), msg));
exports.publish = life("publish", "Scheme published");
exports.activate = life("activate", "Scheme activated");
exports.resume = life("resume", "Scheme resumed");
exports.pause = life("pause", "Scheme paused");
exports.close = life("close", "Scheme closed");
exports.archive = life("archive", "Scheme archived");
exports.duplicate = handle(async (req, res) => { const s = await schemes.duplicateScheme(req, req.params.id); ok(res, s, `Scheme duplicated as ${s.code}`, 201); });
exports.newVersion = handle(async (req, res) => { const s = await schemes.newVersion(req, req.params.id); ok(res, s, `Version ${s.draft_version} opened as a draft`); });
exports.listAssignments = handle(async (req, res) => ok(res, await schemes.listAssignments(req, req.query)));
exports.assign = handle(async (req, res) => { const r = await schemes.assign(req, req.params.id); ok(res, r, `${r.added} assigned, ${r.reappointed} already active`); });
exports.removeAssignment = handle(async (req, res) => ok(res, await schemes.removeAssignment(req, req.params.id), "Assignment removed"));

// ---- scheme targets (Targets button) ----
exports.targetOptions = handle(async (req, res) => ok(res, await targets.options(req, req.query)));
exports.listSchemeTargets = handle(async (req, res) => ok(res, await targets.list(req, req.query)));
exports.createSchemeTarget = handle(async (req, res) => ok(res, await targets.create(req), "Target saved", 201));
exports.updateSchemeTarget = handle(async (req, res) => ok(res, await targets.update(req, req.params.id), "Target updated"));
exports.deleteSchemeTarget = handle(async (req, res) => ok(res, await targets.remove(req, req.params.id), "Target deleted"));
exports.schemeTargetHistory = handle(async (req, res) => ok(res, await targets.history(req, req.params.id)));

// ---- calculations ----
exports.calculate = handle(async (req, res) => {
  const r = await engine.runCalculation(req);
  const written = r.runs.reduce((a, x) => a + (x.created || 0) + (x.updated || 0), 0);
  ok(res, r, `Calculation engine ran for ${r.label} — ${written} record(s) written`);
});
exports.listCalculations = handle(async (req, res) => ok(res, await calcs.list(req, req.query)));
exports.getCalculation = handle(async (req, res) => ok(res, await calcs.getOne(req, req.params.id)));
const calcAct = (action, msg) => handle(async (req, res) => ok(res, await calcs.act(req, req.params.id, action), msg));
exports.submit = calcAct("submit", "Submitted for verification");
exports.verify = calcAct("verify", "Verified");
exports.approve = calcAct("approve", "Approved");
exports.reject = calcAct("reject", "Rejected");
exports.hold = calcAct("hold", "Put on hold");
exports.release = calcAct("release", "Released from hold");
exports.batch = handle(async (req, res) => { const r = await calcs.batch(req); ok(res, r, `${r.done} done, ${r.failed} failed`); });

// ---- adjustments / payouts / rewards / disputes / budget ----
exports.listAdjustments = handle(async (req, res) => ok(res, await finance.listAdjustments(req, req.query)));
exports.suggestAdjustment = handle(async (req, res) => ok(res, await finance.suggestAdjustment(req, req.params.id), "Adjustment suggested", 201));
exports.applyAdjustment = handle(async (req, res) => ok(res, await finance.decideAdjustment(req, req.params.id, "apply"), "Adjustment applied"));
exports.dismissAdjustment = handle(async (req, res) => ok(res, await finance.decideAdjustment(req, req.params.id, "dismiss"), "Adjustment dismissed"));
exports.listPayouts = handle(async (req, res) => ok(res, await finance.listPayouts(req, req.query)));
exports.schedulePayouts = handle(async (req, res) => { const r = await finance.schedulePayouts(req); ok(res, r, `${r.done} scheduled, ${r.failed} failed`); });
exports.processPayouts = handle(async (req, res) => { const r = await finance.processPayouts(req); ok(res, r, `${r.done} marked paid, ${r.failed} failed`); });
exports.holdPayout = handle(async (req, res) => ok(res, await finance.payoutAction(req, req.params.id, "hold"), "Payout on hold"));
exports.releasePayout = handle(async (req, res) => ok(res, await finance.payoutAction(req, req.params.id, "release"), "Payout released"));
exports.cancelPayout = handle(async (req, res) => ok(res, await finance.payoutAction(req, req.params.id, "cancel"), "Payout cancelled — the record returns to Approved"));
exports.listRewards = handle(async (req, res) => ok(res, await finance.listRewards(req, req.query)));
exports.setRewardStatus = handle(async (req, res) => ok(res, await finance.setRewardStatus(req, req.params.id), "Reward updated"));
exports.listDisputes = handle(async (req, res) => ok(res, await finance.listDisputes(req, req.query)));
exports.raiseDispute = handle(async (req, res) => ok(res, await finance.raiseDispute(req), "Dispute raised — payout paused for this record", 201));
exports.resolveDispute = handle(async (req, res) => ok(res, await finance.resolveDispute(req, req.params.id), "Dispute resolved"));
exports.getBudget = handle(async (req, res) => ok(res, await finance.getBudget(req, req.query)));
exports.setBudget = handle(async (req, res) => ok(res, await finance.setBudget(req), "Budget saved"));

// ---- settings / views / audit / reports ----
exports.getSettings = handle(async (req, res) => ok(res, await views.getSettings(req)));
exports.updateSettings = handle(async (req, res) => ok(res, await views.updateSettings(req), "Settings saved"));
// approval levels: the existing settingsService.updateLevels (validation, audit), then the Settings view
exports.updateLevels = handle(async (req, res) => { await settingsService.updateLevels(req); ok(res, await views.getSettings(req), "Approval levels saved"); });
exports.myIncentives = handle(async (req, res) => ok(res, await views.myIncentives(req)));
exports.teamIncentives = handle(async (req, res) => ok(res, await views.teamIncentives(req, req.query)));
exports.audit = handle(async (req, res) => ok(res, await views.audit(req, req.query)));
exports.listReports = handle(async (req, res) => ok(res, await reports.list(req)));
exports.report = handle(async (req, res) => {
  const r = await reports.run(req, req.params.name, req.query);
  const format = String(req.query.format || "json").toLowerCase();
  const send = (type, filename, body) => {
    res.status(200);
    if (typeof res.set === "function") res.set({ "Content-Type": type, ...(filename ? { "Content-Disposition": `attachment; filename="${filename}"` } : {}) });
    return res.send(body);
  };
  if (format === "csv") return send("text/csv; charset=utf-8", `${r.key}.csv`, reports.toCsv(r));
  if (format === "xls" || format === "excel") return send("application/vnd.ms-excel", `${r.key}.xls`, reports.toXls(r));
  if (format === "print" || format === "pdf") return send("text/html; charset=utf-8", null, reports.toPrint(r));
  return ok(res, r);
});

// routes/incentiveManagement.routes.js — NEW (Incentive Management, prototype match, Dec 2026)
// Registers the Incentive Management APIs on the EXISTING incentive router (routes/incentive.routes.js calls
// register(router)), so app.js needs no change. Every route needs the existing JWT login.
// Management routes also need an Incentives permission (Admin / Super Admin pass automatically);
// the service then checks the exact code for each action. Routes a reporting manager or an
// employee must reach (my incentives, approval actions, disputes, rewards, calculations of their
// scope) carry no code at the route: the services decide from the token user, the hierarchy and
// the approval step — never from an employee id sent by the client.
const auth = require("../middleware/auth.middleware");
const { checkAnyPermission } = require("../middleware/permission.middleware");
const { ROUTE } = require("../services/incentive/incentivePermissions");
const c = require("../controllers/incentive/incentiveManagement.controller");

const register = (router) => {
  const need = (codes) => checkAnyPermission(codes);
  const B = "/incentives/manage";
  const mgmt = need(ROUTE.incentiveManagement);

  // module, form lists, dashboard
  router.get(`${B}/health`, auth, c.health);
  router.get(`${B}/meta`, auth, c.meta);
  router.get(`${B}/target-types`, auth, c.targetTypes);
  router.get(`${B}/employees`, auth, mgmt, c.employees);
  router.get(`${B}/filters`, auth, mgmt, c.filters);
  router.get(`${B}/crops`, auth, mgmt, c.crops);
  router.get(`${B}/products`, auth, mgmt, c.products);
  router.get(`${B}/targets`, auth, mgmt, c.targets);
  router.get(`${B}/dashboard`, auth, mgmt, c.dashboard);

  // schemes and lifecycle
  router.get(`${B}/schemes`, auth, mgmt, c.listSchemes);
  router.post(`${B}/schemes`, auth, need(ROUTE.create), c.createScheme);
  router.get(`${B}/schemes/:id`, auth, mgmt, c.getScheme);
  router.put(`${B}/schemes/:id`, auth, need(ROUTE.edit), c.updateScheme);
  router.post(`${B}/schemes/:id/publish`, auth, need(ROUTE.edit), c.publish);
  router.post(`${B}/schemes/:id/activate`, auth, need(ROUTE.edit), c.activate);
  router.post(`${B}/schemes/:id/resume`, auth, need(ROUTE.edit), c.resume);
  router.post(`${B}/schemes/:id/pause`, auth, need(ROUTE.edit), c.pause);
  router.post(`${B}/schemes/:id/close`, auth, need(ROUTE.edit), c.close);
  router.post(`${B}/schemes/:id/archive`, auth, need(ROUTE.delete), c.archive);
  router.post(`${B}/schemes/:id/duplicate`, auth, need(ROUTE.create), c.duplicate);
  router.post(`${B}/schemes/:id/version`, auth, need(ROUTE.create), c.newVersion);

  // assignment and scheme targets (Targets button, decision 31)
  router.get(`${B}/assignments`, auth, mgmt, c.listAssignments);
  router.post(`${B}/schemes/:id/assign`, auth, need(ROUTE.edit), c.assign);
  router.delete(`${B}/assignments/:id`, auth, need(ROUTE.edit), c.removeAssignment);
  router.get(`${B}/scheme-targets/options`, auth, mgmt, c.targetOptions);
  router.get(`${B}/scheme-targets`, auth, mgmt, c.listSchemeTargets);
  router.post(`${B}/scheme-targets`, auth, need(ROUTE.edit), c.createSchemeTarget);
  router.put(`${B}/scheme-targets/:id`, auth, need(ROUTE.edit), c.updateSchemeTarget);
  router.delete(`${B}/scheme-targets/:id`, auth, need(ROUTE.edit), c.deleteSchemeTarget);
  router.get(`${B}/scheme-targets/:id/history`, auth, mgmt, c.schemeTargetHistory);

  // calculation and approval
  router.post(`${B}/calculate`, auth, need(ROUTE.run), c.calculate);
  router.get(`${B}/calculations`, auth, c.listCalculations); // scope decided in the service
  router.post(`${B}/calculations/batch`, auth, c.batch); // per-record checks in the service
  router.get(`${B}/calculations/:id`, auth, c.getCalculation);
  router.post(`${B}/calculations/:id/submit`, auth, need(ROUTE.run), c.submit);
  router.post(`${B}/calculations/:id/verify`, auth, c.verify); // reporting manager needs no code
  router.post(`${B}/calculations/:id/approve`, auth, c.approve);
  router.post(`${B}/calculations/:id/reject`, auth, c.reject);
  router.post(`${B}/calculations/:id/hold`, auth, c.hold);
  router.post(`${B}/calculations/:id/release`, auth, c.release);

  // adjustments, payouts, rewards, disputes, budget
  router.get(`${B}/adjustments`, auth, mgmt, c.listAdjustments);
  router.post(`${B}/calculations/:id/adjust`, auth, need(ROUTE.adjustments), c.suggestAdjustment);
  router.post(`${B}/adjustments/:id/apply`, auth, need(ROUTE.adjustments), c.applyAdjustment);
  router.post(`${B}/adjustments/:id/dismiss`, auth, need(ROUTE.adjustments), c.dismissAdjustment);
  router.get(`${B}/payouts`, auth, mgmt, c.listPayouts);
  router.post(`${B}/payouts/schedule`, auth, need(ROUTE.payouts), c.schedulePayouts);
  router.post(`${B}/payouts/process`, auth, need(ROUTE.payouts), c.processPayouts);
  router.post(`${B}/payouts/:id/hold`, auth, need(ROUTE.payouts), c.holdPayout);
  router.post(`${B}/payouts/:id/release`, auth, need(ROUTE.payouts), c.releasePayout);
  router.post(`${B}/payouts/:id/cancel`, auth, need(ROUTE.payouts), c.cancelPayout);
  router.get(`${B}/rewards`, auth, c.listRewards); // own rewards without an Incentives code
  router.post(`${B}/rewards/:id/status`, auth, need(ROUTE.rewards), c.setRewardStatus);
  router.get(`${B}/disputes`, auth, c.listDisputes); // own / team without an Incentives code
  router.post(`${B}/disputes`, auth, c.raiseDispute); // own or team record (checked in the service)
  router.post(`${B}/disputes/:id/resolve`, auth, need(ROUTE.resolveDisputes), c.resolveDispute);
  router.get(`${B}/budget`, auth, mgmt, c.getBudget);
  router.put(`${B}/budget`, auth, need(ROUTE.budget), c.setBudget);

  // settings, views, audit, reports
  router.get(`${B}/settings`, auth, mgmt, c.getSettings);
  router.put(`${B}/settings`, auth, need(ROUTE.settings), c.updateSettings);
  // approval levels (moved from the old Settings page): same rules, same service
  router.put(`${B}/approval-levels`, auth, need(ROUTE.settings), c.updateLevels);
  router.get(`${B}/my-incentives`, auth, c.myIncentives); // the token user only
  router.get(`${B}/team-incentives`, auth, c.teamIncentives); // own reporting line (service)
  router.get(`${B}/audit`, auth, mgmt, c.audit);
  router.get(`${B}/reports`, auth, mgmt, c.listReports);
  router.get(`${B}/reports/:name`, auth, mgmt, c.report);
  return router;
};

module.exports = { register };

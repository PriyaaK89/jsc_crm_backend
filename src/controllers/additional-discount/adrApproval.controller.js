// Additional Discount (ADR): RSM recommendation, final decision, credit review,
// approval matrix and routing preview.
const X = require("./adrHelpers");
const S = require("../../models/additional-discount/adrSettings.model");
const A = require("../../services/additional-discount/adrAccess");
const W = require("../../services/additional-discount/adrWorkflow");
const AP = require("../../models/business-plan/bpApproval.model");
const db = require("../../config/db");
const { CODES } = require("../../services/additional-discount/adrConstants");

const { HttpError, ok, wrap } = X;

const ACTION_MESSAGE = {
  APPROVE: "recommended and sent for final approval",
  REJECT: "rejected",
  CLARIFY: "sent back for clarification",
};

exports.rsmDecision = wrap(async (req, res) => {
  const r = await W.rsmDecision(req, X.reqId(req), req.body || {});
  const action = String((req.body || {}).action || "").toUpperCase();
  ok(res, r, `${r.request_no} ${ACTION_MESSAGE[action] || r.status_label}`);
});

exports.finalDecision = wrap(async (req, res) => {
  const r = await W.finalDecision(req, X.reqId(req), req.body || {});
  ok(res, r, `${r.request_no}: ${r.status_label}`);
});

exports.creditReview = wrap(async (req, res) => {
  const r = await W.creditReview(req, X.reqId(req), req.body || {});
  ok(res, r, "Credit review recorded");
});

// Approval Matrix screen: the routing rule, which job roles count as RSM, who the final
// approvers are. Read-only here; the RSM job roles are changed in Settings.
exports.matrix = wrap(async (req, res) => {
  const settings = await S.getSettings();
  const rules = AP.parseRoles(settings.rsm_job_roles);
  const [roles] = await db.query(
    `SELECT jr.id, jr.name, jr.level, COUNT(u.id) AS active_users
     FROM job_roles jr LEFT JOIN users u ON u.job_role_id = jr.id AND u.is_active = 1
     GROUP BY jr.id, jr.name, jr.level
     ORDER BY jr.level IS NULL, jr.level, jr.id`,
  );
  ok(res, {
    stages: [
      { stage: 1, name: "RSM recommendation", who: "The first active RSM above the employee in the reporting line (users.reporting_under)", activates_discount: false, skipped_when: "No RSM in the reporting line (or Admin / Super Admin reached first)" },
      { stage: 2, name: "Final approval", who: "Super Admin, Admin, or any user with FINAL_APPROVE_ADDITIONAL_DISCOUNT (first decision wins)", activates_discount: true },
    ],
    rsm_job_roles_setting: settings.rsm_job_roles,
    job_roles: roles.map((r) => ({
      id: Number(r.id),
      name: r.name,
      level: r.level === null ? null : Number(r.level),
      active_users: Number(r.active_users) || 0,
      counts_as_rsm: AP.isFinalRole({ job_role: r.name, job_role_id: Number(r.id), job_role_level: r.level === null ? null : Number(r.level) }, rules),
    })),
    final_approvers: await A.finalApproverList(),
    validity_days: settings.validity_days,
    rules: [
      "RSM approval is a recommendation only; nothing can be used on Sales before final approval.",
      "Any one final approver decides; the others can no longer act on that request.",
      "Final approval can approve all lines, approve part of the quantity, lower the discount, or reject lines (remarks are mandatory for rejection).",
      "The approved discount is fixed in ₹ per unit at final approval.",
      "Nobody approves their own request.",
    ],
  });
});

// Who would approve a request of this employee. ?user_id= (default: me).
// Other employees: Admin, settings managers, VIEW_ALL, or the employee's managers.
exports.routingPreview = wrap(async (req, res) => {
  const acc = await A.access(req);
  const userId = X.optId(req.query.user_id, "employee") || req.user.id;
  if (userId !== req.user.id && !acc.isAdmin && !acc.codes.has(CODES.SETTINGS) && !acc.codes.has(CODES.VIEW_ALL)) {
    const team = await A.teamIds(req);
    if (!team.includes(userId)) throw new HttpError(403, "You can preview the routing only for yourself or your team");
  }
  const settings = await S.getSettings();
  const found = await A.findRsm(userId, settings.rsm_job_roles);
  ok(res, {
    user_id: userId,
    route: found.rsm ? "RSM_THEN_FINAL" : "DIRECT_TO_FINAL",
    rsm: found.rsm,
    reason: found.reason,
    chain: found.chain,
  });
});

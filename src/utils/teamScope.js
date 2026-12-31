// utils/teamScope.js — NEW (31 Dec 2026): "whose parties may this user look at, and for which employee".
//
// Used by the Team Ledgers page (CRM + APK) and the employee filter of the Aging Report.
//
// resolveTeamScope(req, { financialSeesAll })
//   -> null when the account is inactive, else { access, seesAll, teamIds }
//      seesAll = Admin / Super Admin, VIEW_ALL_DISTRIBUTORS (the Dealer List rule) and, when
//                financialSeesAll is set (CRM report pages), VIEW_FINANCIAL_REPORT
//      teamIds = the user and everybody below him in the reporting line (users.reporting_under);
//                null when seesAll
//
// employeeUserIds(scope, employeeId, includeTeam)
//   -> the user ids whose assigned parties are shown:
//        no employee chosen : null (everything the scope allows) for seesAll, else teamIds
//        employee chosen    : [employee] or, with includeTeam, the employee and his whole team
//      An employee outside the user's team -> throws { status: 403 }.
const Permission = require("../models/permission.model");
const userModel = require("../models/user.model");

const VIEW_ALL_DISTRIBUTORS = "VIEW_ALL_DISTRIBUTORS";
const VIEW_FINANCIAL_REPORT = "VIEW_FINANCIAL_REPORT";

const httpError = (status, message) => Object.assign(new Error(message), { status });

const positiveId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const truthy = (v) => ["1", "true", "yes", "on"].includes(String(v || "").trim().toLowerCase());

const resolveTeamScope = async (req, { financialSeesAll = false } = {}) => {
  const access = req.access || (await Permission.getUserAccess(req.user.id));
  if (!access || !access.isActive) return null;
  const seesAll = !!(access.isAdmin
    || access.codes.has(VIEW_ALL_DISTRIBUTORS)
    || (financialSeesAll && access.codes.has(VIEW_FINANCIAL_REPORT)));
  const teamIds = seesAll ? null : (await userModel.getSubordinateIds(req.user.id)).map(Number);
  return { access, seesAll, teamIds };
};

const employeeUserIds = async (scope, employeeId, includeTeam) => {
  const emp = positiveId(employeeId);
  if (!emp) return scope.seesAll ? null : scope.teamIds;
  if (!scope.seesAll && !scope.teamIds.includes(emp)) {
    throw httpError(403, "This employee is not in your reporting team");
  }
  if (!includeTeam) return [emp];
  const ids = (await userModel.getSubordinateIds(emp)).map(Number);
  return scope.seesAll ? ids : ids.filter((id) => scope.teamIds.includes(id));
};

module.exports = { resolveTeamScope, employeeUserIds, positiveId, truthy, httpError, VIEW_ALL_DISTRIBUTORS, VIEW_FINANCIAL_REPORT };

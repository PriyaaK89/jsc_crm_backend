// services/incentive/incentivePermissions.js — NEW (Incentive Management, Release 1, Dec 2026)
// Permission codes of the "Incentives" card (rows added by sql/INC2_incentive_permissions.sql),
// what each route needs, and the data-scope rules. Uses the existing permission system only:
// Permission.getUserAccess (roles, user_permissions, Marketing automatic codes), Admin /
// Super Admin = everything, and the existing hierarchy (userModel.getSubordinateIds).
//
// Money rules are always enforced on the server, also when PERMISSION_ENFORCEMENT=audit:
// approval actions, own-record and scope checks never fall back to "allow".
const Permission = require("../../models/permission.model");
const userModel = require("../../models/user.model");
const db = require("../../config/db");
const { LEVEL_CODES } = require("./incentiveConstants");

const INC = Object.freeze({
  VIEW: "VIEW_INCENTIVES",
  CREATE: "CREATE_INCENTIVE_SCHEMES",
  EDIT: "EDIT_INCENTIVE_SCHEMES",
  DELETE: "DELETE_INCENTIVE_SCHEMES",
  RUN: "RUN_INCENTIVE_CALCULATION",
  SEE_ALL: "SEE_ALL_INCENTIVES",
  VERIFY_ACCOUNTS: "VERIFY_INCENTIVES_ACCOUNTS",
  VERIFY_HR: "VERIFY_INCENTIVES_HR",
  APPROVE_MANAGEMENT: "APPROVE_INCENTIVES_MANAGEMENT",
  APPROVE_FINAL: "APPROVE_INCENTIVES_FINAL",
  SETTINGS: "MANAGE_INCENTIVE_SETTINGS",
  // NEW (Incentive Management, Dec 2026) — decision 26; grantable only by Admin / Super Admin
  PAYOUTS: "MANAGE_INCENTIVE_PAYOUTS",
  BUDGET: "MANAGE_INCENTIVE_BUDGET",
  ADJUSTMENTS: "MANAGE_INCENTIVE_ADJUSTMENTS",
  RESOLVE_DISPUTES: "RESOLVE_INCENTIVE_DISPUTES",
  REWARDS: "MANAGE_INCENTIVE_REWARDS",
});
const MANAGEMENT_CODES = Object.freeze([INC.PAYOUTS, INC.BUDGET, INC.ADJUSTMENTS, INC.RESOLVE_DISPUTES, INC.REWARDS]);

const APPROVAL_CODES = Object.freeze(Object.values(LEVEL_CODES));

// what each group of routes needs (any one code; Admin / Super Admin always pass)
const ROUTE = Object.freeze({
  management: [INC.VIEW, INC.CREATE, INC.EDIT, INC.DELETE, INC.RUN, INC.SEE_ALL, INC.SETTINGS, ...APPROVAL_CODES],
  view: [INC.VIEW, INC.SEE_ALL, INC.CREATE, INC.EDIT, INC.RUN],
  create: [INC.CREATE],
  edit: [INC.EDIT],
  delete: [INC.DELETE],
  run: [INC.RUN],
  approve: [...APPROVAL_CODES],
  settings: [INC.SETTINGS],
  // NEW (Incentive Management): the Incentive Management tabs accept any Incentives code, the five new ones included
  incentiveManagement: [INC.VIEW, INC.CREATE, INC.EDIT, INC.DELETE, INC.RUN, INC.SEE_ALL, INC.SETTINGS, ...APPROVAL_CODES, ...MANAGEMENT_CODES],
  payouts: [INC.PAYOUTS],
  budget: [INC.BUDGET],
  adjustments: [INC.ADJUSTMENTS],
  resolveDisputes: [INC.RESOLVE_DISPUTES],
  rewards: [INC.REWARDS],
});

const loadAccess = async (req) => {
  if (req.access && req.access.codes) return req.access;
  const access = await Permission.getUserAccess(req.user.id);
  req.access = access || undefined;
  return access;
};

const has = (access, code) => !!access && access.isActive !== false && (access.isAdmin || access.codes.has(code));
const hasAny = (access, codes) => codes.some((c) => has(access, c));

// whole reporting line below `userId` (existing helper; includes userId itself)
const teamIds = async (userId) => (await userModel.getSubordinateIds(userId)).map(Number);
const directReportIds = async (userId) => {
  const [rows] = await db.query("SELECT id FROM users WHERE reporting_under = ?", [userId]);
  return [Number(userId), ...rows.map((r) => Number(r.id))];
};

// Who approves at the Reporting Manager level: the same rule as the Beat Plan approver
// (controllers/beatPlan.controller.js resolveApproverId): reporting_under, else approver_id;
// never the employee himself. An inactive manager cannot approve.
const resolveManager = async (conn, employeeId) => {
  const [[emp]] = await conn.query("SELECT id, reporting_under, approver_id FROM users WHERE id = ?", [employeeId]);
  if (!emp) return null;
  const id = emp.reporting_under || emp.approver_id || null;
  if (!id || Number(id) === Number(employeeId)) return null;
  const [[mgr]] = await conn.query("SELECT id, name, is_active FROM users WHERE id = ?", [id]);
  if (!mgr || Number(mgr.is_active) === 0) return null;
  return { id: Number(mgr.id), name: mgr.name };
};

/**
 * Which employees' incentives may this user list?  { all: true } or { employeeIds }.
 * Admin / Super Admin / SEE_ALL_INCENTIVES: everyone. Everyone else: their reporting line
 * (decision C5, existing hierarchy) — own records are always included.
 */
const listScope = async (access, userId) => {
  if (access && (access.isAdmin || has(access, INC.SEE_ALL))) return { all: true };
  return { employeeIds: await teamIds(userId) };
};

module.exports = {
  INC, APPROVAL_CODES, MANAGEMENT_CODES, ROUTE, loadAccess, has, hasAny, teamIds, directReportIds, resolveManager, listScope,
};

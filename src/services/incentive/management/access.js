// services/incentive/management/access.js — NEW (Incentive Management, Dec 2026)
// Who is calling and what they may see. Built ONLY on the existing permission system
// (Permission.getUserAccess via incentivePermissions.loadAccess) and the existing hierarchy.
// The employee for "my" data always comes from the login token, never from the request.
const { loadAccess, has, hasAny, listScope, teamIds, INC, APPROVAL_CODES, MANAGEMENT_CODES } = require("../incentivePermissions");
const { forbidden } = require("../incentiveError");

const ANY_INCENTIVE_CODE = [INC.VIEW, INC.CREATE, INC.EDIT, INC.DELETE, INC.RUN, INC.SEE_ALL, INC.SETTINGS, ...APPROVAL_CODES, ...MANAGEMENT_CODES];

const context = async (req) => {
  const userId = Number(req.user.id);
  const access = await loadAccess(req);
  if (!access || access.isActive === false) throw forbidden("Your account is not active.");
  const scope = await listScope(access, userId);
  return {
    userId, access, scope, isAdmin: !!access.isAdmin,
    has: (code) => has(access, code),
    hasAny: (codes) => hasAny(access, codes),
    management: hasAny(access, ANY_INCENTIVE_CODE),
  };
};

const requireAny = (ctx, codes, message) => {
  if (!ctx.hasAny(codes)) throw forbidden(message || "You do not have permission for this action.");
};

// may this user see this employee's incentive data? (own, team, or everyone with SEE_ALL / Admin)
const canSeeEmployee = (ctx, employeeId) => ctx.scope.all || (ctx.scope.employeeIds || []).includes(Number(employeeId)) || Number(employeeId) === ctx.userId;

// reporting line below a user (excluding the user) — Team method and Team tab
const reportsOf = async (userId) => (await teamIds(userId)).filter((id) => Number(id) !== Number(userId));

module.exports = { context, requireAny, canSeeEmployee, reportsOf, ANY_INCENTIVE_CODE, INC };

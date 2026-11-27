const Permission = require("../models/permission.model");
const userModel = require("../models/user.model");
const { featureName } = require("../utils/marketingAccess");

// PERMISSION_ENFORCEMENT=audit logs a denial and lets the request through, for a
// short rollout check only. Any other value, or no value, enforces permissions.
const isAuditMode = () => process.env.PERMISSION_ENFORCEMENT === "audit";

// `extra` adds fields to the 403 body (e.g. which feature is missing); the message stays
// the same as before for every existing check.
const deny = (req, res, next, codes, extra = null) => {
  if (isAuditMode()) {
    console.warn(
      `[PERMISSION AUDIT] user ${req.user.id} would be denied ${req.method} ${req.originalUrl} (needs ${codes.join(" or ")})`,
    );
    return next();
  }
  return res.status(403).json({
    success: false,
    message: (extra && extra.message) || "You do not have permission to perform this action",
    ...(extra ? { code: "PERMISSION_DENIED", required_permission: extra.required_permission } : {}),
  });
};

const loadAccess = async (req, res) => {
  const access = await Permission.getUserAccess(req.user.id);
  if (!access || !access.isActive) {
    res.status(403).json({
      success: false,
      message: "Your account is not active. Please contact admin.",
    });
    return null;
  }
  req.access = access;
  return access;
};

const guard = (codes, isSelf = () => false) => async (req, res, next) => {
  try {
    const access = await loadAccess(req, res);
    if (!access) return undefined;

    if (access.isAdmin || isSelf(req) || codes.some((c) => access.codes.has(c))) {
      return next();
    }
    return deny(req, res, next, codes);
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

const toList = (codes) => (Array.isArray(codes) ? codes : [codes]);

// needs this permission
const checkPermission = (code) => guard(toList(code));

// needs at least one of these permissions
const checkAnyPermission = (codes) => guard(toList(codes));

// the record belongs to the logged-in user, or the user has the permission.
// `key` is read from the URL params, the query string, then the body.
const checkPermissionOrSelf = (codes, key) =>
  guard(toList(codes), (req) => {
    const value = req.params[key] ?? req.query[key] ?? req.body?.[key];
    return value !== undefined && Number(value) === Number(req.user.id);
  });

// A Marketing APK feature (utils/marketingAccess APK.*).
// Allowed: Admin / Super Admin, the feature permission (automatic for department 2,
// assigned for everyone else), or one of `alsoAllow`: the existing office permission
// that already covers the same work on the web (e.g. CREATE_TRANSACTION for sales orders).
// The 403 names the feature, so the APK and React can show which permission to ask for.
const requireFeature = (code, alsoAllow = []) => {
  const allowed = [code, ...toList(alsoAllow)];
  return async (req, res, next) => {
    try {
      const access = await loadAccess(req, res);
      if (!access) return undefined;
      if (access.isAdmin || allowed.some((c) => access.codes.has(c))) return next();
      return deny(req, res, next, allowed, {
        message: `You do not have permission to use ${featureName(code)}. Please ask your admin.`,
        required_permission: code,
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  };
};

// Data of one employee (attendance, visits, route, target history).
// Allowed: Admin / Super Admin or one of `codes` (every employee, as before);
//          the employee himself (selfForAll: true keeps the old checkPermissionOrSelf rule);
//          a Marketing employee (department 2) for himself or anybody in his own reporting
//          team (users.reporting_under, any depth) - never other employees.
// `key` is read from the URL params, the query string, then the body.
// allowWithoutTarget: when the request names no employee, a Marketing employee may pass
// (only for APIs whose controller already limits the data to the caller's hierarchy).
const checkPermissionOrTeam = (codes, key, { selfForAll = true, allowWithoutTarget = false } = {}) => {
  const list = toList(codes);
  return async (req, res, next) => {
    try {
      const access = await loadAccess(req, res);
      if (!access) return undefined;
      if (access.isAdmin || list.some((c) => access.codes.has(c))) return next();

      const raw = req.params[key] ?? req.query[key] ?? req.body?.[key];
      const hasTarget = raw !== undefined && raw !== null && String(raw).trim() !== "";
      const target = hasTarget ? Number(raw) : null;
      const me = Number(req.user.id);

      if (hasTarget && target === me && (selfForAll || access.isMarketing)) return next();

      if (access.isMarketing) {
        if (!hasTarget && allowWithoutTarget) return next();
        if (hasTarget && Number.isInteger(target) && target > 0) {
          const team = (await userModel.getSubordinateIds(me)).map(Number);
          if (team.includes(target)) return next();
        }
      }
      return deny(req, res, next, list);
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  };
};

// Admin and Super Admin only, using the role stored in the database
const checkAdmin = guard([]);

// Super Admin only, using the role stored in the database
const checkSuperAdmin = async (req, res, next) => {
  try {
    const access = await loadAccess(req, res);
    if (!access) return undefined;
    if (access.role === "SUPER_ADMIN") return next();
    return res.status(403).json({
      success: false,
      message: "Only Super Admin can do this",
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

module.exports = {
  checkPermission,
  checkAnyPermission,
  checkPermissionOrSelf,
  checkPermissionOrTeam,
  requireFeature,
  checkAdmin,
  checkSuperAdmin,
  isAuditMode,
};

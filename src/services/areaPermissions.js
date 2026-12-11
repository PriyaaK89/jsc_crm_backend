// services/areaAssignment/areaPermissions.js — NEW (Area Assignment permissions, Dec 2026)
//
// Permissions for the Assign Area page (Misc → Assign Area). They are rows of the `permissions`
// table (module "Area Assignment", see sql/D3_area_and_draft_review_permissions.sql), so they
// appear on Permission Management and are assigned like every other permission.
//
//   VIEW_AREA_ASSIGNMENT    open Assign Area, list employees, see any employee's assigned areas
//   UPDATE_AREA_ASSIGNMENT  assign / change / clear employees' areas (includes viewing)
//
// Admin and Super Admin keep automatic access. Overriding the manager-coverage rule stays
// Super Admin only (OVERRIDE_ROLES in the controller, unchanged).
// Without these permissions the existing rule for reading areas is unchanged: own areas and
// the areas of employees below you in the hierarchy (used by Assign Target).

const Permission = require("../../models/permission.model");

const AREA_PERMISSIONS = Object.freeze({
  VIEW: "VIEW_AREA_ASSIGNMENT",
  UPDATE: "UPDATE_AREA_ASSIGNMENT",
});

// what each Assign Area route needs (any one of the codes); used by the routes file
const AREA_ROUTE_PERMISSIONS = Object.freeze({
  view: [AREA_PERMISSIONS.VIEW, AREA_PERMISSIONS.UPDATE],
  update: [AREA_PERMISSIONS.UPDATE],
});

// may this user see the areas of ANY employee? (Admin / Super Admin, or an Area Assignment
// permission). Read from the database, like the permission middleware. Audit mode does not
// widen this: it is a data scope, not an action switch.
const canViewAllAreas = async (req) => {
  let access = req.access;
  if (!access || !access.codes) {
    access = await Permission.getUserAccess(req.user.id);
    if (access) req.access = access;
  }
  if (!access || access.isActive === false) return false;
  if (access.isAdmin) return true;
  return AREA_ROUTE_PERMISSIONS.view.some((code) => access.codes.has(code));
};

module.exports = { AREA_PERMISSIONS, AREA_ROUTE_PERMISSIONS, canViewAllAreas };

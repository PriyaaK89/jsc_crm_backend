// utils/beatAccess.js — NEW (Package C: Area-Based Beat Management, Dec 2026)
// Who may use "Manage Beats". Decided here on the server for every request (the APK only hides
// the tab / buttons).
//   Admin / Super Admin          -> everything, every beat of the company
//   VIEW_BEATS                   -> see the beats of the own team (+ beats the user created)
//   CREATE_BEAT                  -> create beats for the own team
//   EDIT_BEAT                    -> edit / reassign / activate / deactivate beats of the own team
//   MANAGE_BEATS                 -> VIEW + CREATE + EDIT
// "Own team" = the user and everybody reporting to him at any depth (users.reporting_under).
// PERMISSION_ENFORCEMENT=audit behaves like the permission middleware: logs and lets through.
const Permission = require("../models/permission.model");

const BEAT_CODES = Object.freeze({
  VIEW: "VIEW_BEATS",
  CREATE: "CREATE_BEAT",
  EDIT: "EDIT_BEAT",
  MANAGE: "MANAGE_BEATS",
});

const NONE = Object.freeze({ isAdmin: false, view: false, create: false, edit: false, manage: false, any: false });

const fromAccess = (a) => {
  if (!a || !a.isActive) return NONE;
  const isAdmin = !!a.isAdmin;
  const has = (code) => isAdmin || a.codes.has(code) || a.codes.has(BEAT_CODES.MANAGE);
  const create = has(BEAT_CODES.CREATE);
  const edit = has(BEAT_CODES.EDIT);
  const view = has(BEAT_CODES.VIEW) || create || edit;
  return { isAdmin, view, create, edit, manage: isAdmin || a.codes.has(BEAT_CODES.MANAGE), any: view };
};

const getBeatAccess = async (userId) => fromAccess(await Permission.getUserAccess(userId));

const isAuditMode = () => process.env.PERMISSION_ENFORCEMENT === "audit";

// need: "view" | "create" | "edit"; throws via makeError(status, message) when not allowed
const requireBeatAccess = async (userId, need, makeError) => {
  const access = await getBeatAccess(userId);
  if (access[need]) return access;
  if (isAuditMode()) {
    console.warn(`[PERMISSION AUDIT] user ${userId} would be denied beat "${need}" (needs ${BEAT_CODES[need.toUpperCase()] || need} or ${BEAT_CODES.MANAGE})`);
    return { ...access, [need]: true, view: true, any: true };
  }
  const what = { view: "view beats", create: "create beats", edit: "edit beats" }[need] || "manage beats";
  throw makeError(403, `You do not have permission to ${what}. Please ask your admin.`);
};

// for the APK screens: which buttons to show
const beatPermissionsPayload = (access) => ({
  view: !!access.view,
  create: !!access.create,
  edit: !!access.edit,
  manage: !!access.manage,
});

module.exports = { BEAT_CODES, getBeatAccess, requireBeatAccess, beatPermissionsPayload, fromAccess };

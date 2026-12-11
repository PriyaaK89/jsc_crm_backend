// services/drafts/draftPermissions.js — NEW (transaction drafts, Dec 2026)
//
// Permissions for transaction drafts. They are rows of the `permissions` table (module
// "Transaction Drafts", see sql/D2_transaction_draft_permissions.sql), so they appear on the
// existing Permission Management page and are assigned like every other permission.
//
//   VIEW_TRANSACTION_DRAFTS        see and open own drafts (read only)
//   CREATE_TRANSACTION_DRAFTS      save new drafts (and see own drafts)
//   EDIT_TRANSACTION_DRAFTS        change own drafts (and see own drafts)
//   DELETE_TRANSACTION_DRAFTS      delete own drafts (and see own drafts)
//   MANAGE_ALL_TRANSACTION_DRAFTS  view, save, change, delete and post the drafts of ALL users
//   REVIEW_ALL_TRANSACTION_DRAFTS  view the drafts of ALL users, read only (added by D3).
//                                  Other users' drafts can't be changed, deleted or posted with it;
//                                  own drafts follow the user's own-draft permissions.
//
// Admin and Super Admin pass every check (same rule as the rest of the CRM).
// Posting a draft also needs the transaction's own create permission, which the existing
// create route already checks (e.g. CREATE_TRANSACTION); nothing about that changes.

const Permission = require("../../models/permission.model");
const { isAuditMode } = require("../../middleware/permission.middleware");

const DRAFT_PERMISSIONS = Object.freeze({
  VIEW: "VIEW_TRANSACTION_DRAFTS",
  CREATE: "CREATE_TRANSACTION_DRAFTS",
  EDIT: "EDIT_TRANSACTION_DRAFTS",
  DELETE: "DELETE_TRANSACTION_DRAFTS",
  MANAGE_ALL: "MANAGE_ALL_TRANSACTION_DRAFTS",
  REVIEW_ALL: "REVIEW_ALL_TRANSACTION_DRAFTS",
});
const P = DRAFT_PERMISSIONS;

// what each draft route needs (any one of the codes); used by routes/transactionDraft.routes.js
const DRAFT_ROUTE_PERMISSIONS = Object.freeze({
  read: [P.VIEW, P.CREATE, P.EDIT, P.DELETE, P.MANAGE_ALL, P.REVIEW_ALL],
  create: [P.CREATE, P.MANAGE_ALL],
  edit: [P.EDIT, P.MANAGE_ALL],
  delete: [P.DELETE, P.MANAGE_ALL],
});

// The caller's draft rights. Uses req.access loaded by the permission middleware; reads it
// from the database when missing (never from the token or the request).
// PERMISSION_ENFORCEMENT=audit lets the ACTIONS through as everywhere else, but never widens
// whose drafts a user can reach (ownership is data protection, not a permission switch).
const draftAccess = async (req) => {
  let access = req.access;
  if (!access || !access.codes) {
    access = await Permission.getUserAccess(req.user.id);
    req.access = access || undefined;
  }
  const userId = Number(req.user.id);
  if (!access || access.isActive === false) {
    return { userId, isAdmin: false, all: false, seeAll: false, view: false, create: false, edit: false, delete: false };
  }
  const isAdmin = !!access.isAdmin;
  const holds = (code) => isAdmin || !!(access.codes && access.codes.has(code));
  const audit = isAuditMode();
  const all = holds(P.MANAGE_ALL);
  const seeAll = all || holds(P.REVIEW_ALL);
  const any = seeAll || holds(P.VIEW) || holds(P.CREATE) || holds(P.EDIT) || holds(P.DELETE);
  return {
    userId,
    isAdmin,
    all,                                   // change / delete / post the drafts of every user
    seeAll,                                // see the drafts of every user (all, or REVIEW_ALL)
    view: any || audit,                    // own drafts (everyone's when `all`)
    create: all || holds(P.CREATE) || audit,
    edit: all || holds(P.EDIT) || audit,
    delete: all || holds(P.DELETE) || audit,
  };
};

const isOwner = (draft, acc) => !!draft && Number(draft.created_by) === acc.userId;

// may this user see / open this draft at all?
const canSee = (draft, acc) => !!draft && acc.view && (acc.seeAll || isOwner(draft, acc));

// may this user change, delete or post this draft? (own draft, or MANAGE_ALL / Admin).
// REVIEW_ALL alone never reaches another user's draft for these.
const canModify = (draft, acc) => !!draft && (acc.all || isOwner(draft, acc));

// per-draft flags returned to the CRM, so the screens show only the buttons that will work
const flagsFor = (draft, acc) => {
  const open = draft.status === "DRAFT";
  const reach = acc.all || isOwner(draft, acc);
  return {
    can_edit: open && reach && acc.edit,
    can_delete: open && reach && acc.delete,
    can_post: open && reach && acc.view, // plus the transaction's create permission (route)
  };
};

module.exports = { DRAFT_PERMISSIONS, DRAFT_ROUTE_PERMISSIONS, draftAccess, canSee, canModify, isOwner, flagsFor };

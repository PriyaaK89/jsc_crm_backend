// Additional Discount (ADR): who may do what, and who the RSM is.
//
// RSM rule (users.reporting_under ONLY — users.approver_id is never used, so nobody outside
// the requester's actual reporting chain can be picked):
//   walk up from the requester's reporting_under; inactive managers are passed over;
//   the first ACTIVE manager whose job role matches adr_settings.rsm_job_roles is the RSM
//   (same matcher as Business Plan: "RSM", "Regional Sales Manager", "id:<n>", "level:<n>";
//   "Regional Sales Manager (R.S.M)" matches). An active Admin / Super Admin reached first,
//   the top of the chain, a loop, or 25 levels mean: no RSM -> straight to final approval.
//   The requester never approves their own request.
const db = require("../../config/db");
const H = require("../../controllers/business-plan/bpHelpers");
const AP = require("../../models/business-plan/bpApproval.model");
const userModel = require("../../models/user.model");
const { CODES, ADMIN_ROLES, MAX_CHAIN_DEPTH } = require("./adrConstants");
const { isLedgerAssignedTo } = require("../../utils/ledgerAssignment"); // NEW — several employees per ledger

const loadNode = async (runner, id) => {
  const [rows] = await runner.query(
    `SELECT u.id, u.name, u.is_active, u.reporting_under,
            jr.id AS job_role_id, jr.name AS job_role, jr.level AS job_role_level, r.name AS role
     FROM users u
     LEFT JOIN job_roles jr ON jr.id = u.job_role_id
     LEFT JOIN roles r ON r.id = u.role_id
     WHERE u.id = ?`,
    [id],
  );
  return rows[0] || null;
};

const isActiveUser = (n) => !!n && Number(n.is_active) === 1;
const isAdminNode = (n) => !!n && ADMIN_ROLES.includes(String(n.role || "").toUpperCase());

// -> { rsm: {id, name, job_role} | null, reason, chain: [{id, name, job_role, active}] }
const findRsm = async (requesterId, rulesText, runner = db) => {
  const rules = AP.parseRoles(rulesText);
  const chain = [];
  const me = await loadNode(runner, requesterId);
  if (!me) return { rsm: null, reason: "Requester not found", chain };
  const seen = new Set([Number(requesterId)]);
  let nextId = me.reporting_under ? Number(me.reporting_under) : null;
  let depth = 0;
  while (nextId) {
    if (seen.has(nextId)) return { rsm: null, reason: "The reporting line has a loop", chain };
    if (depth >= MAX_CHAIN_DEPTH) return { rsm: null, reason: `The reporting line is longer than ${MAX_CHAIN_DEPTH} levels`, chain };
    seen.add(nextId);
    depth += 1;
    const m = await loadNode(runner, nextId);
    if (!m) return { rsm: null, reason: "The reporting line ends (manager not found)", chain };
    chain.push({ id: Number(m.id), name: m.name, job_role: m.job_role || m.role || null, active: isActiveUser(m) });
    if (isActiveUser(m)) {
      if (AP.isFinalRole({ job_role: m.job_role, job_role_id: m.job_role_id, job_role_level: m.job_role_level }, rules)) {
        return { rsm: { id: Number(m.id), name: m.name, job_role: m.job_role }, reason: "RSM found in the reporting line", chain };
      }
      if (isAdminNode(m)) return { rsm: null, reason: `The reporting line reaches ${m.role === "SUPER_ADMIN" ? "Super Admin" : "Admin"} before an RSM`, chain };
    }
    nextId = m.reporting_under ? Number(m.reporting_under) : null;
  }
  return { rsm: null, reason: "No RSM in the reporting line", chain };
};

// active Admin / Super Admin + active users holding FINAL_APPROVE_ADDITIONAL_DISCOUNT
const finalApproverIds = async (runner = db, excludeIds = []) => {
  const [rows] = await runner.query(
    `SELECT DISTINCT u.id
     FROM users u
     LEFT JOIN roles r ON r.id = u.role_id
     WHERE u.is_active = 1
       AND (r.name IN (?)
            OR EXISTS (SELECT 1 FROM user_permissions up
                       JOIN permissions p ON p.id = up.permission_id
                       WHERE up.user_id = u.id AND up.is_allowed = 1 AND p.code = ?))`,
    [ADMIN_ROLES, CODES.FINAL],
  );
  const skip = new Set(excludeIds.map(Number));
  return rows.map((r) => Number(r.id)).filter((id) => !skip.has(id));
};

const finalApproverList = async (runner = db) => {
  const [rows] = await runner.query(
    `SELECT u.id, u.name, r.name AS role, jr.name AS job_role,
            CASE WHEN r.name IN (?) THEN 'ROLE' ELSE 'PERMISSION' END AS source
     FROM users u
     LEFT JOIN roles r ON r.id = u.role_id
     LEFT JOIN job_roles jr ON jr.id = u.job_role_id
     WHERE u.is_active = 1
       AND (r.name IN (?)
            OR EXISTS (SELECT 1 FROM user_permissions up
                       JOIN permissions p ON p.id = up.permission_id
                       WHERE up.user_id = u.id AND up.is_allowed = 1 AND p.code = ?))
     ORDER BY source DESC, u.name ASC`,
    [ADMIN_ROLES, ADMIN_ROLES, CODES.FINAL],
  );
  return rows.map((r) => ({ id: Number(r.id), name: r.name, role: r.role, job_role: r.job_role, source: r.source }));
};

// ---------------------------------------------------------------- request-level access
const access = async (req) => H.getAccess(req);
const has = (acc, code) => H.hasCode(acc, code);

const canFinal = (acc) => acc.isAdmin || acc.codes.has(CODES.FINAL);
const finalActedAs = (acc) => (acc.role === "SUPER_ADMIN" ? "SUPER_ADMIN" : acc.role === "ADMIN" ? "ADMIN" : "PERMISSION");

// me + everybody below me (reporting_under), cached on the request
const teamIds = async (req) => {
  if (!req._adrTeam) req._adrTeam = (await userModel.getSubordinateIds(req.user.id)).map(Number);
  return req._adrTeam;
};

// List scope: null = every request; otherwise { userIds, rsmId, final }
//   own requests always; team with VIEW_TEAM; RSM-assigned to me; final approvers see the
//   requests waiting for / decided at final approval; VIEW_ALL / reports / admin see all.
const listScope = async (req) => {
  const acc = await access(req);
  if (acc.isAdmin || acc.codes.has(CODES.VIEW_ALL)) return null;
  const userIds = acc.codes.has(CODES.VIEW_TEAM) ? await teamIds(req) : [Number(req.user.id)];
  return {
    userIds,
    rsmId: Number(req.user.id),
    final: acc.codes.has(CODES.FINAL),
    rsmQueue: acc.codes.has(CODES.RSM_QUEUE),
  };
};

// SQL condition for a scope, on alias r (adr_requests)
const scopeSql = (scope) => {
  if (scope === null) return { sql: "1=1", params: [] };
  const parts = ["r.requested_by IN (?)", "r.rsm_user_id = ?"];
  const params = [scope.userIds.length ? scope.userIds : [0], scope.rsmId];
  if (scope.final) parts.push("(r.status <> 'DRAFT' AND (r.current_stage = 'FINAL' OR r.final_decided_at IS NOT NULL OR r.rsm_skipped = 1 OR r.status IN ('APPROVED','PARTIALLY_APPROVED','REJECTED','EXPIRED')))");
  if (scope.rsmQueue) parts.push("(r.status <> 'DRAFT' AND r.rsm_user_id IS NOT NULL)");
  return { sql: `(${parts.join(" OR ")})`, params };
};

const canSeeRequest = async (req, r) => {
  const scope = await listScope(req);
  if (scope === null) return true;
  const me = Number(req.user.id);
  if (scope.userIds.includes(Number(r.requested_by))) return true;
  if (r.rsm_user_id && Number(r.rsm_user_id) === me) return true;
  if (scope.final && r.status !== "DRAFT") return true;
  if (scope.rsmQueue && r.status !== "DRAFT" && r.rsm_user_id) return true;
  return false;
};

// Parties the user may raise a request for: own parties (ledgers.employee_under = me, or an
// additional employee of the ledger);
// Admin / Super Admin: every Sundry Debtors ledger.
const partyAllowed = async (req, partyLedgerId, runner = db) => {
  const acc = await access(req);
  const [rows] = await runner.query(
    `SELECT l.id, l.ledger_name, l.employee_under, l.state, l.gst_no
     FROM ledgers l
     JOIN account_groups ag ON ag.id = l.group_id
     WHERE l.id = ? AND ag.group_name = 'Sundry Debtors'`,
    [partyLedgerId],
  );
  const p = rows[0];
  if (!p) return { ok: false, reason: "Party not found (it must be a Sundry Debtors ledger)" };
  if (acc.isAdmin || Number(p.employee_under) === Number(req.user.id)) return { ok: true, party: p };
  if (await isLedgerAssignedTo(runner, p.id, req.user.id)) return { ok: true, party: p };
  return { ok: false, reason: "You can raise a request only for parties assigned to you" };
};

module.exports = {
  loadNode,
  findRsm,
  finalApproverIds,
  finalApproverList,
  access,
  has,
  canFinal,
  finalActedAs,
  teamIds,
  listScope,
  scopeSql,
  canSeeRequest,
  partyAllowed,
};

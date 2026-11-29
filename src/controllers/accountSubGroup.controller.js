// Ledger sub-groups (one level under an account group).
//   GET    /account-sub-groups?account_group_id=&search=&status=&page=&limit=   any logged-in user
//                                                   (dropdowns, like /account-group-list)
//   GET    /account-sub-groups/:id
//   POST   /account-sub-groups      CREATE_ACCOUNT_GROUP  { account_group_id, sub_group_name, description? }
//   PUT    /account-sub-groups/:id  UPDATE_ACCOUNT_GROUP  { account_group_id, sub_group_name, description?, status? }
//   DELETE /account-sub-groups/:id  DELETE_ACCOUNT_GROUP  (only when no ledger uses it)
//
// Rules (Tally-like hierarchy, no circular chains possible):
//   * the parent is always an existing account group, never the root "Primary" group and
//     never another sub-group - so a chain can never loop back on itself;
//   * names are unique across all account groups and sub-groups (case-insensitive);
//   * a sub-group that ledgers use cannot move to another account group or be deleted,
//     so a ledger's sub-group always belongs to that ledger's own account group.
const SubGroup = require("../models/accountSubGroup.model");

const bad = (res, status, message) => res.status(status).json({ success: false, message });

const cleanName = (v) => String(v === undefined || v === null ? "" : v).replace(/\s+/g, " ").trim();

const validateParent = async (accountGroupIdRaw) => {
  const accountGroupId = Number(accountGroupIdRaw);
  if (!Number.isInteger(accountGroupId) || accountGroupId <= 0) return { error: "Please select the account group" };
  const group = await SubGroup.getAccountGroup(accountGroupId);
  if (!group) return { error: "Account group not found" };
  if (Number(group.is_primary) === 1 || group.parent_group_id === null || group.parent_group_id === undefined) {
    return { error: `Sub-groups cannot be created directly under "${group.group_name}"` };
  }
  return { accountGroupId, group };
};

const validateName = async (name, exceptId = null) => {
  if (name.length < 2) return "Sub-group name must be at least 2 characters";
  if (name.length > 150) return "Sub-group name can be at most 150 characters";
  if (await SubGroup.findAccountGroupByName(name)) return `"${name}" is already an account group name`;
  if (await SubGroup.findSubGroupByName(name, exceptId)) return `Sub-group "${name}" already exists`;
  return null;
};

exports.listSubGroups = async (req, res) => {
  try {
    const status = req.query.status === undefined || req.query.status === "" ? undefined : Number(req.query.status);
    const out = await SubGroup.list({
      accountGroupId: Number(req.query.account_group_id) || undefined,
      search: String(req.query.search || "").trim() || undefined,
      status: status === 0 || status === 1 ? status : undefined,
      page: req.query.page,
      limit: req.query.limit,
    });
    return res.json({ success: true, data: out.items, pagination: out.pagination });
  } catch (err) {
    console.error("List sub-groups error:", err);
    return bad(res, 500, "Could not load sub-groups");
  }
};

exports.getSubGroup = async (req, res) => {
  try {
    const row = await SubGroup.getById(Number(req.params.id));
    if (!row) return bad(res, 404, "Sub-group not found");
    return res.json({ success: true, data: row });
  } catch (err) {
    console.error("Get sub-group error:", err);
    return bad(res, 500, "Could not load the sub-group");
  }
};

exports.createSubGroup = async (req, res) => {
  try {
    const parent = await validateParent(req.body && req.body.account_group_id);
    if (parent.error) return bad(res, 400, parent.error);
    const name = cleanName(req.body && req.body.sub_group_name);
    const nameError = await validateName(name);
    if (nameError) return bad(res, 400, nameError);
    const description = cleanName(req.body && req.body.description).slice(0, 255) || null;

    let id;
    try {
      id = await SubGroup.create({ accountGroupId: parent.accountGroupId, name, description, createdBy: req.user.id });
    } catch (e) {
      if (e && e.code === "ER_DUP_ENTRY") return bad(res, 400, `Sub-group "${name}" already exists`);
      throw e;
    }
    return res.status(201).json({ success: true, message: "Sub-group created", data: await SubGroup.getById(id) });
  } catch (err) {
    console.error("Create sub-group error:", err);
    return bad(res, 500, "Could not create the sub-group");
  }
};

exports.updateSubGroup = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await SubGroup.getById(id);
    if (!existing) return bad(res, 404, "Sub-group not found");

    const parent = await validateParent(
      req.body && req.body.account_group_id !== undefined ? req.body.account_group_id : existing.account_group_id,
    );
    if (parent.error) return bad(res, 400, parent.error);

    const name = cleanName(req.body && req.body.sub_group_name !== undefined ? req.body.sub_group_name : existing.sub_group_name);
    const nameError = await validateName(name, id);
    if (nameError) return bad(res, 400, nameError);

    const usedBy = await SubGroup.countLedgers(id);
    if (usedBy > 0 && Number(parent.accountGroupId) !== Number(existing.account_group_id)) {
      return bad(res, 400, `${usedBy} ledger(s) use this sub-group, so it cannot move to another account group`);
    }

    const statusRaw = req.body && req.body.status;
    const status = statusRaw === undefined || statusRaw === null || statusRaw === "" ? Number(existing.status) : Number(statusRaw) ? 1 : 0;
    const description = req.body && req.body.description !== undefined
      ? cleanName(req.body.description).slice(0, 255) || null
      : existing.description;

    try {
      await SubGroup.update(id, { accountGroupId: parent.accountGroupId, name, description, status, updatedBy: req.user.id });
    } catch (e) {
      if (e && e.code === "ER_DUP_ENTRY") return bad(res, 400, `Sub-group "${name}" already exists`);
      throw e;
    }
    return res.json({ success: true, message: "Sub-group updated", data: await SubGroup.getById(id) });
  } catch (err) {
    console.error("Update sub-group error:", err);
    return bad(res, 500, "Could not update the sub-group");
  }
};

exports.deleteSubGroup = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await SubGroup.getById(id);
    if (!existing) return bad(res, 404, "Sub-group not found");
    const usedBy = await SubGroup.countLedgers(id);
    if (usedBy > 0) {
      return bad(res, 400, `${usedBy} ledger(s) use this sub-group. Move them to another sub-group (or none) first.`);
    }
    await SubGroup.remove(id);
    return res.json({ success: true, message: "Sub-group deleted" });
  } catch (err) {
    console.error("Delete sub-group error:", err);
    return bad(res, 500, "Could not delete the sub-group");
  }
};

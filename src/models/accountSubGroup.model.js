// Ledger sub-groups: one level under an account group (Tally style, e.g.
// Sundry Debtors > Local Dealers / Distributors / Retailers).
// ledgers.group_id always stays the main account group; ledgers.sub_group_id (nullable)
// points here. Every existing query that finds parties by account group is unchanged.
const db = require("../config/db");

const SELECT = `
  SELECT sg.id, sg.account_group_id, ag.group_name AS account_group_name, sg.sub_group_name,
         sg.description, sg.status, sg.created_by, cu.name AS created_by_name,
         DATE_FORMAT(sg.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
         DATE_FORMAT(sg.updated_at, '%Y-%m-%d %H:%i:%s') AS updated_at,
         (SELECT COUNT(*) FROM ledgers l WHERE l.sub_group_id = sg.id) AS ledger_count
  FROM account_sub_groups sg
  LEFT JOIN account_groups ag ON ag.id = sg.account_group_id
  LEFT JOIN users cu ON cu.id = sg.created_by`;

const getById = async (id, conn = db) => {
  const [rows] = await conn.query(`${SELECT} WHERE sg.id = ?`, [id]);
  return rows[0] || null;
};

// { accountGroupId, search, status, page, limit } -> { items, pagination }
const list = async ({ accountGroupId, search, status, page = 1, limit = 50 } = {}) => {
  const where = [];
  const params = [];
  if (accountGroupId) {
    where.push("sg.account_group_id = ?");
    params.push(accountGroupId);
  }
  if (status === 0 || status === 1) {
    where.push("sg.status = ?");
    params.push(status);
  }
  if (search) {
    where.push("(sg.sub_group_name LIKE ? OR ag.group_name LIKE ?)");
    params.push(`%${search}%`, `%${search}%`);
  }
  const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 500);
  const pg = Math.max(Number(page) || 1, 1);
  const [[cnt]] = await db.query(
    `SELECT COUNT(*) AS total FROM account_sub_groups sg LEFT JOIN account_groups ag ON ag.id = sg.account_group_id${whereSql}`,
    params,
  );
  const [rows] = await db.query(
    `${SELECT}${whereSql} ORDER BY ag.group_name ASC, sg.sub_group_name ASC LIMIT ? OFFSET ?`,
    [...params, lim, (pg - 1) * lim],
  );
  const total = Number(cnt && cnt.total) || 0;
  return { items: rows, pagination: { page: pg, limit: lim, total, total_pages: Math.max(Math.ceil(total / lim), 1) } };
};

// name used by another sub-group (case-insensitive), optionally ignoring one id
const findSubGroupByName = async (name, exceptId = null) => {
  const [rows] = await db.query(
    `SELECT id, account_group_id, sub_group_name FROM account_sub_groups
     WHERE LOWER(TRIM(sub_group_name)) = LOWER(TRIM(?))${exceptId ? " AND id <> ?" : ""} LIMIT 1`,
    exceptId ? [name, exceptId] : [name],
  );
  return rows[0] || null;
};

// name used by an account group (Tally: group names are unique across the whole tree)
const findAccountGroupByName = async (name) => {
  const [rows] = await db.query(
    `SELECT id, group_name FROM account_groups WHERE LOWER(TRIM(group_name)) = LOWER(TRIM(?)) LIMIT 1`,
    [name],
  );
  return rows[0] || null;
};

const getAccountGroup = async (id) => {
  const [rows] = await db.query(`SELECT id, group_name, parent_group_id, is_primary FROM account_groups WHERE id = ?`, [id]);
  return rows[0] || null;
};

const create = async ({ accountGroupId, name, description, createdBy }) => {
  const [res] = await db.query(
    `INSERT INTO account_sub_groups (account_group_id, sub_group_name, description, status, created_by)
     VALUES (?, ?, ?, 1, ?)`,
    [accountGroupId, name, description, createdBy],
  );
  return res.insertId;
};

const update = async (id, { accountGroupId, name, description, status, updatedBy }) => {
  await db.query(
    `UPDATE account_sub_groups
     SET account_group_id = ?, sub_group_name = ?, description = ?, status = ?, updated_by = ?
     WHERE id = ?`,
    [accountGroupId, name, description, status, updatedBy, id],
  );
};

const remove = async (id) => {
  await db.query(`DELETE FROM account_sub_groups WHERE id = ?`, [id]);
};

const countLedgers = async (id) => {
  const [[row]] = await db.query(`SELECT COUNT(*) AS c FROM ledgers WHERE sub_group_id = ?`, [id]);
  return Number(row && row.c) || 0;
};

const countForGroup = async (accountGroupId) => {
  const [[row]] = await db.query(`SELECT COUNT(*) AS c FROM account_sub_groups WHERE account_group_id = ?`, [accountGroupId]);
  return Number(row && row.c) || 0;
};

// ---- ledger side ----

// Validates a ledger's sub-group against its account group.
// Returns { subGroupId: number|null } or { error: string }.
const resolveForLedger = async (groupId, subGroupIdRaw) => {
  if (subGroupIdRaw === undefined || subGroupIdRaw === null || String(subGroupIdRaw).trim() === "" ||
      String(subGroupIdRaw).trim() === "null") {
    return { subGroupId: null };
  }
  const subGroupId = Number(subGroupIdRaw);
  if (!Number.isInteger(subGroupId) || subGroupId <= 0) return { error: "Invalid sub-group" };
  const sg = await getById(subGroupId);
  if (!sg) return { error: "Sub-group not found" };
  if (Number(sg.account_group_id) !== Number(groupId)) {
    return { error: `Sub-group "${sg.sub_group_name}" belongs to ${sg.account_group_name || "another group"}, not to the selected account group` };
  }
  if (Number(sg.status) !== 1) return { error: `Sub-group "${sg.sub_group_name}" is inactive` };
  return { subGroupId };
};

const setLedgerSubGroup = async (ledgerId, subGroupId) => {
  await db.query(`UPDATE ledgers SET sub_group_id = ? WHERE id = ?`, [subGroupId, ledgerId]);
};

const getLedgerSubGroup = async (ledgerId) => {
  const [rows] = await db.query(
    `SELECT l.id, l.group_id, l.sub_group_id, sg.sub_group_name
     FROM ledgers l LEFT JOIN account_sub_groups sg ON sg.id = l.sub_group_id WHERE l.id = ?`,
    [ledgerId],
  );
  return rows[0] || null;
};

module.exports = {
  getById,
  list,
  findSubGroupByName,
  findAccountGroupByName,
  getAccountGroup,
  create,
  update,
  remove,
  countLedgers,
  countForGroup,
  resolveForLedger,
  setLedgerSubGroup,
  getLedgerSubGroup,
};

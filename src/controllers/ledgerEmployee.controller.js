// Ledger ↔ employee assignments (multiple employees per ledger).
//
//   GET    /ledger-employees/:ledgerId                 primary + additional employees
//   POST   /ledger-employees/:ledgerId                 { user_ids: [..] }   add employees
//   DELETE /ledger-employees/:ledgerId/:userId         remove one employee
//   PUT    /ledger-employees/:ledgerId/primary         { user_id, keep_previous = true }
//
// Who may change assignments: Admin / Super Admin, UPDATE_LEDGER or MANAGE_LEDGER_EMPLOYEES
// (checked in routes/ledger.routes.js with the existing permission middleware).
// Every change runs in one transaction with the ledger row locked, and is written to
// ledger_employee_assignment_log.
const db = require("../config/db");
const model = require("../models/ledgerEmployee.model");

const MAX_PER_REQUEST = 50;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const toId = (v, label) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `Invalid ${label}`);
  return n;
};

const fail = (res, err, where) => {
  if (err instanceof HttpError) return res.status(err.status).json({ success: false, message: err.message });
  console.error(`${where} Error:`, err);
  return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
};

// runs fn(conn) in a transaction; always releases the connection
const inTransaction = async (fn) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (err) {
    try {
      await conn.rollback();
    } catch (_) {
      /* connection already broken */
    }
    throw err;
  } finally {
    conn.release();
  }
};

// GET /ledger-employees/:ledgerId
const getLedgerEmployees = async (req, res) => {
  try {
    const ledgerId = toId(req.params.ledgerId, "ledger");
    const data = await model.getAssignment(db, ledgerId);
    if (!data) throw new HttpError(404, "Ledger not found");
    return res.status(200).json({ success: true, data });
  } catch (err) {
    return fail(res, err, "getLedgerEmployees");
  }
};

// POST /ledger-employees/:ledgerId   { user_ids: [1, 2] }  (or { user_id: 1 })
const addLedgerEmployees = async (req, res) => {
  try {
    const ledgerId = toId(req.params.ledgerId, "ledger");
    const raw = Array.isArray(req.body?.user_ids)
      ? req.body.user_ids
      : req.body?.user_id !== undefined
        ? [req.body.user_id]
        : [];
    if (!raw.length) throw new HttpError(400, "Select at least one employee");
    if (raw.length > MAX_PER_REQUEST) throw new HttpError(400, `You can add up to ${MAX_PER_REQUEST} employees at a time`);
    const userIds = [...new Set(raw.map((v) => toId(v, "employee")))];
    const me = Number(req.user.id);

    const result = await inTransaction(async (conn) => {
      const ledger = await model.getLedger(conn, ledgerId, true);
      if (!ledger) throw new HttpError(404, "Ledger not found");

      const users = await model.getUsers(conn, userIds);
      const missing = userIds.filter((id) => !users.some((u) => u.id === id));
      if (missing.length) throw new HttpError(400, `Employee not found: ${missing.join(", ")}`);
      const inactive = users.filter((u) => !u.is_active);
      if (inactive.length) {
        throw new HttpError(400, `Inactive employees cannot be assigned: ${inactive.map((u) => u.name).join(", ")}`);
      }

      const added = [];
      const already = [];
      // in the order the employees were selected (the first one may become primary)
      const ordered = userIds.map((id) => users.find((u) => u.id === id));
      for (const u of ordered) {
        if (Number(ledger.employee_under) === u.id) {
          already.push(u.name); // already the primary employee
          continue;
        }
        if (await model.activate(conn, ledgerId, u.id, me)) {
          await model.log(conn, ledgerId, u.id, "ADDED", me);
          added.push(u);
        } else {
          already.push(u.name);
        }
      }

      // a ledger without a primary employee: the first one added becomes primary,
      // so the existing single-employee screens and reports keep working
      let primarySet = null;
      if ((ledger.employee_under === null || ledger.employee_under === undefined) && added.length) {
        const first = added[0];
        await model.setPrimary(conn, ledgerId, first.id, me); // CHANGED (Dec 2026): who changed it
        await model.deactivate(conn, ledgerId, first.id, me);
        await model.log(conn, ledgerId, first.id, "PRIMARY_SET", me, "first employee of the ledger");
        primarySet = first.name;
      }
      return { added: added.map((u) => u.name), already, primarySet };
    });

    if (!result.added.length) {
      return res.status(409).json({
        success: false,
        message: `Already assigned to this ledger: ${result.already.join(", ")}`,
      });
    }
    const data = await model.getAssignment(db, ledgerId);
    let message = `Assigned: ${result.added.join(", ")}`;
    if (result.already.length) message += ` (already assigned: ${result.already.join(", ")})`;
    if (result.primarySet) message += `. ${result.primarySet} is the primary employee.`;
    return res.status(200).json({ success: true, message, data });
  } catch (err) {
    return fail(res, err, "addLedgerEmployees");
  }
};

// DELETE /ledger-employees/:ledgerId/:userId
const removeLedgerEmployee = async (req, res) => {
  try {
    const ledgerId = toId(req.params.ledgerId, "ledger");
    const userId = toId(req.params.userId, "employee");
    const me = Number(req.user.id);

    const wasPrimary = await inTransaction(async (conn) => {
      const ledger = await model.getLedger(conn, ledgerId, true);
      if (!ledger) throw new HttpError(404, "Ledger not found");

      if (Number(ledger.employee_under) === userId) {
        // removing the primary employee leaves the ledger without one (same as the old
        // "unassign"); the additional employees keep their access
        await model.setPrimary(conn, ledgerId, null, me); // CHANGED (Dec 2026): who changed it
        await model.log(conn, ledgerId, userId, "PRIMARY_REMOVED", me);
        return true;
      }
      if (!(await model.deactivate(conn, ledgerId, userId, me))) {
        throw new HttpError(404, "This employee is not assigned to the ledger");
      }
      await model.log(conn, ledgerId, userId, "REMOVED", me);
      return false;
    });

    const data = await model.getAssignment(db, ledgerId);
    return res.status(200).json({
      success: true,
      message: wasPrimary
        ? "Primary employee removed. Choose a new primary employee so sales and targets are credited."
        : "Employee removed from the ledger",
      data,
    });
  } catch (err) {
    return fail(res, err, "removeLedgerEmployee");
  }
};

// PUT /ledger-employees/:ledgerId/primary   { user_id, keep_previous = true }
// The previous primary stays on the ledger as an additional employee unless keep_previous = false.
const setPrimaryLedgerEmployee = async (req, res) => {
  try {
    const ledgerId = toId(req.params.ledgerId, "ledger");
    const userId = toId(req.body?.user_id, "employee");
    const keepPrevious = req.body?.keep_previous !== false && req.body?.keep_previous !== "false";
    const me = Number(req.user.id);

    await inTransaction(async (conn) => {
      const ledger = await model.getLedger(conn, ledgerId, true);
      if (!ledger) throw new HttpError(404, "Ledger not found");
      const [user] = await model.getUsers(conn, [userId]);
      if (!user) throw new HttpError(400, "Employee not found");
      if (!user.is_active) throw new HttpError(400, `${user.name} is inactive and cannot be the primary employee`);

      const previous = ledger.employee_under === null || ledger.employee_under === undefined ? null : Number(ledger.employee_under);
      if (previous === userId) throw new HttpError(409, `${user.name} is already the primary employee`);

      await model.setPrimary(conn, ledgerId, userId, me); // CHANGED (Dec 2026): who changed it
      await model.deactivate(conn, ledgerId, userId, me); // no longer an "additional" row
      await model.log(conn, ledgerId, userId, "PRIMARY_SET", me);

      if (previous !== null) {
        if (keepPrevious) {
          await model.activate(conn, ledgerId, previous, me);
          await model.log(conn, ledgerId, previous, "ADDED", me, "was primary");
        } else {
          await model.log(conn, ledgerId, previous, "PRIMARY_REMOVED", me);
        }
      }
    });

    const data = await model.getAssignment(db, ledgerId);
    return res.status(200).json({ success: true, message: "Primary employee updated", data });
  } catch (err) {
    return fail(res, err, "setPrimaryLedgerEmployee");
  }
};

module.exports = { getLedgerEmployees, addLedgerEmployees, removeLedgerEmployee, setPrimaryLedgerEmployee };

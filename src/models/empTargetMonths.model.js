// models/empTargetMonths.model.js — NEW (Target Management, Dec 2026)
// Edited month amounts of multi-month targets (table employee_target_months, sql/TM1).
// Only EDITED months are stored; an unedited month is an equal share of the original target.
// If the table has not been created yet, reads return "no edits" so every existing screen
// keeps working; saving returns a clear error.
const db = require("../config/db");

const NO_TABLE = (e) => e && (e.code === "ER_NO_SUCH_TABLE" || /no such table/i.test(e.message || ""));

class MonthsTableMissing extends Error {
  constructor() {
    super("Monthly target editing is not set up yet: run sql/TM1_employee_target_months.sql");
    this.code = "TM_TABLE_MISSING";
  }
}

// targetIds -> Map(targetId -> Map(month_no -> amount))
const getOverrides = async (targetIds, conn = db) => {
  const out = new Map();
  const ids = [...new Set((targetIds || []).map(Number).filter((n) => n > 0))];
  if (!ids.length) return out;
  try {
    const [rows] = await conn.query(
      `SELECT employee_target_id, month_no, planned_amount
         FROM employee_target_months
        WHERE employee_target_id IN (${ids.map(() => "?").join(",")})`,
      ids
    );
    rows.forEach((r) => {
      const id = Number(r.employee_target_id);
      if (!out.has(id)) out.set(id, new Map());
      out.get(id).set(Number(r.month_no), Number(r.planned_amount));
    });
  } catch (e) {
    if (!NO_TABLE(e)) throw e;
  }
  return out;
};

// changes = [{ month_no, planned_amount }]; planned_amount null -> back to the equal share
const saveOverrides = async (conn, targetId, changes, userId) => {
  try {
    for (const c of changes) {
      if (c.planned_amount === null) {
        await conn.query(
          `DELETE FROM employee_target_months WHERE employee_target_id = ? AND month_no = ?`,
          [targetId, c.month_no]
        );
        continue;
      }
      const [res] = await conn.query(
        `UPDATE employee_target_months SET planned_amount = ?, updated_by = ?
          WHERE employee_target_id = ? AND month_no = ?`,
        [c.planned_amount, userId, targetId, c.month_no]
      );
      if (!res.affectedRows) {
        await conn.query(
          `INSERT INTO employee_target_months (employee_target_id, month_no, planned_amount, updated_by)
           VALUES (?, ?, ?, ?)`,
          [targetId, c.month_no, c.planned_amount, userId]
        );
      }
    }
  } catch (e) {
    if (NO_TABLE(e)) throw new MonthsTableMissing();
    throw e;
  }
};

// all edits of a target (its dates / duration changed, or it is deleted)
const clearOverrides = async (conn, targetId) => {
  try {
    await conn.query(`DELETE FROM employee_target_months WHERE employee_target_id = ?`, [targetId]);
  } catch (e) {
    if (!NO_TABLE(e)) throw e;
  }
};

module.exports = { getOverrides, saveOverrides, clearOverrides, MonthsTableMissing };

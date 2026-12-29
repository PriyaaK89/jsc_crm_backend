// models/business-plan/bpProductAbs.js — NEW (Dec 2026)
// ABS figures of a Business Plan product line (columns from sql/EN2):
//   abs_qty    ABS quantity (same unit as the sales quantity, e.g. kg)
//   abs_value  ABS value (₹)
//   per_kg_abs = abs_value / abs_qty, calculated by the server (0 when abs_qty is 0)
// Before EN2 is run the columns are missing: lists show 0 and saving ignores the ABS fields.
const db = require("../../config/db");

const COLS = ["abs_qty", "abs_value", "per_kg_abs"];

// found = remembered; missing = probed again after 60 s
let probe = null;
const hasAbsColumns = async () => {
  if (probe && (probe.ok || Date.now() - probe.at < 60000)) return probe.ok;
  let ok = false;
  try {
    await db.query(`SELECT ${COLS.join(", ")} FROM bp_product_lines LIMIT 0`);
    ok = true;
  } catch (e) {
    ok = false;
  }
  probe = { ok, at: Date.now() };
  return ok;
};

// SELECT fragment for alias `pl`
const absSelect = async (alias = "pl") =>
  (await hasAbsColumns())
    ? COLS.map((c) => `${alias}.${c}`).join(", ")
    : COLS.map((c) => `0 AS ${c}`).join(", ");

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const round2 = (n) => Math.round(num(n) * 100) / 100;

const perKg = (qty, value) => (num(qty) > 0 ? round2(num(value) / num(qty)) : 0);

// the three fields of a line for the API (per kg always recalculated from qty / value)
const absFields = (l) => ({
  abs_qty: num(l.abs_qty),
  abs_value: num(l.abs_value),
  per_kg_abs: perKg(l.abs_qty, l.abs_value),
});

module.exports = { COLS, hasAbsColumns, absSelect, absFields, perKg, _resetProbe: () => { probe = null; } };

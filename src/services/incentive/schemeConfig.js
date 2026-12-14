// services/incentive/schemeConfig.js — NEW (Incentive Management, Release 1, Dec 2026)
// Validates and normalises a scheme version's rules (method + amounts + source filters).
// Nothing here has a default amount, rate or slab: every number comes from the scheme
// (decision B8). Defaults exist only for the confirmed eligibility rules (B1a, B3, B4).
const C = require("./incentiveConstants");
const { bad } = require("./incentiveError");

const num = (v, name, { min = null, max = null, allowNull = false, integer = false } = {}) => {
  if (v === null || v === undefined || v === "") {
    if (allowNull) return null;
    throw bad(`${name} is required.`);
  }
  const n = Number(v);
  if (!Number.isFinite(n)) throw bad(`${name} must be a number.`);
  if (integer && !Number.isInteger(n)) throw bad(`${name} must be a whole number.`);
  if (min !== null && n < min) throw bad(`${name} must be at least ${min}.`);
  if (max !== null && n > max) throw bad(`${name} must be at most ${max}.`);
  return n;
};
const bool = (v, dflt) => (v === undefined || v === null || v === "" ? dflt : v === true || v === 1 || v === "1" || v === "true");
const idList = (v, name) => {
  if (v === undefined || v === null || v === "") return [];
  const arr = Array.isArray(v) ? v : String(v).split(",");
  const out = arr.map((x) => Number(x));
  if (out.some((x) => !Number.isInteger(x) || x <= 0)) throw bad(`${name} must be a list of ids.`);
  return [...new Set(out)];
};
const pick = (v, allowed, name, dflt) => {
  if (v === undefined || v === null || v === "") {
    if (dflt !== undefined) return dflt;
    throw bad(`${name} is required.`);
  }
  if (!allowed.includes(v)) throw bad(`${name} must be one of: ${allowed.join(", ")}.`);
  return v;
};
const pickList = (v, allowed, name, dflt) => {
  if (v === undefined || v === null || (Array.isArray(v) && !v.length)) return [...dflt];
  const arr = Array.isArray(v) ? v : String(v).split(",");
  arr.forEach((x) => { if (!allowed.includes(x)) throw bad(`${name}: "${x}" is not allowed (${allowed.join(", ")}).`); });
  return [...new Set(arr)];
};

const validateSlabs = (raw) => {
  if (!Array.isArray(raw) || !raw.length) throw bad("Add at least one slab.");
  const slabs = raw.map((s, i) => ({
    from_pct: num(s.from_pct, `Slab ${i + 1} from %`, { min: 0 }),
    to_pct: num(s.to_pct, `Slab ${i + 1} to %`, { min: 0, allowNull: true }),
    amount_type: pick(s.amount_type, ["FIXED", "PERCENT_OF_ACHIEVED"], `Slab ${i + 1} amount type`),
    value: num(s.value, `Slab ${i + 1} value`, { min: 0 }),
    label: s.label ? String(s.label).trim().slice(0, 60) : null,
  })).sort((a, b) => a.from_pct - b.from_pct);
  slabs.forEach((s, i) => {
    if (s.to_pct !== null && s.to_pct <= s.from_pct) throw bad(`Slab ${i + 1}: "to %" must be above "from %".`);
    if (s.amount_type === "PERCENT_OF_ACHIEVED" && s.value > 100) throw bad(`Slab ${i + 1}: percentage cannot exceed 100.`);
    const next = slabs[i + 1];
    if (next) {
      if (s.to_pct === null) throw bad(`Slab ${i + 1} is open-ended but another slab follows it.`);
      if (next.from_pct < s.to_pct) throw bad(`Slabs ${i + 1} and ${i + 2} overlap.`);
    }
  });
  return slabs;
};

/**
 * @returns normalised config (stored as config_json)
 */
const validateConfig = ({ measure, method, target_source: targetSource, config = {} }) => {
  pick(measure, C.MEASURES, "Measure");
  pick(method, C.METHODS, "Calculation method");
  pick(targetSource, C.MEASURE_TARGET_SOURCES[measure], `Target source for ${measure}`);
  const c = config || {};
  const out = {};

  // ---- method ----
  const hasTarget = targetSource !== "NONE";
  out.min_achievement_pct = num(c.min_achievement_pct, "Minimum achievement %", { min: 0, allowNull: true });
  out.min_achieved_value = num(c.min_achieved_value, "Minimum achieved value", { min: 0, allowNull: true });
  if (out.min_achievement_pct !== null && !hasTarget) throw bad("Minimum achievement % needs a target source.");
  out.cap_amount = num(c.cap_amount, "Maximum incentive (cap)", { min: 0, allowNull: true });
  if (out.cap_amount === 0) throw bad("Cap must be above 0, or left empty.");

  if (method === "SLAB") {
    if (!hasTarget) throw bad("Achievement slabs need a target source.");
    out.slabs = validateSlabs(c.slabs);
  } else if (method === "PERCENT_OF_ACHIEVEMENT") {
    out.rate_pct = num(c.rate_pct, "Incentive %", { min: 0, max: 100 });
  } else if (method === "FIXED") {
    out.amount = num(c.amount, "Fixed amount", { min: 0 });
    if (out.min_achievement_pct === null && out.min_achieved_value === null) {
      throw bad("A fixed incentive needs a condition: minimum achievement % or minimum achieved value.");
    }
  } else if (method === "PER_UNIT") {
    out.rate = num(c.rate, "Rate per unit", { min: 0 });
    out.unit_size = num(c.unit_size, "Unit size", { min: 0, allowNull: true }) || 1;
    if (out.unit_size <= 0) throw bad("Unit size must be above 0.");
  }

  // ---- source filters (only columns verified in your database) ----
  if (measure === "SALES") {
    out.basis = pick(c.basis, C.SALES_BASES, "Sales basis", "AMOUNT");
    out.net_of_credit_notes = bool(c.net_of_credit_notes, false); // decision B1: gross by default
    out.stock_category_ids = idList(c.stock_category_ids, "Stock categories");
    out.stock_item_ids = idList(c.stock_item_ids, "Stock items");
    if (out.basis === "QUANTITY" && !out.stock_item_ids.length && !out.stock_category_ids.length) {
      throw bad("Quantity-based sales incentives need stock items or categories (units differ between items).");
    }
    if (targetSource === "SCHEME_TARGET" && !out.stock_item_ids.length && !out.stock_category_ids.length) {
      throw bad("Scheme targets for sales are only for chosen categories / items; otherwise use the employee targets.");
    }
    if (targetSource === "EMPLOYEE_TARGET" && out.basis === "QUANTITY") {
      throw bad("Employee sales targets are amounts; quantity basis needs a scheme target or no target.");
    }
  }
  if (measure === "VISITS") {
    out.required_statuses = pickList(c.required_statuses, C.VISIT_STATUSES, "Visit statuses", C.VISIT_DEFAULT_STATUSES);
    if (out.required_statuses.includes("NOT_VERIFIED")) throw bad("NOT_VERIFIED visits can never qualify.");
    out.visit_types = pickList(c.visit_types, C.VISIT_TYPES, "Visit types", []);
    out.visit_purposes = pickList(c.visit_purposes, C.VISIT_PURPOSES, "Visit purposes", []);
    out.min_duration_seconds = num(c.min_duration_seconds, "Minimum visit duration (seconds)", { min: 1, allowNull: true, integer: true });
    out.require_location = bool(c.require_location, false);
    out.dedupe_same_party_same_day = bool(c.dedupe_same_party_same_day, true);
  }
  if (measure === "ABS") {
    out.statuses = pickList(c.statuses, C.ABS_STATUSES, "ABS statuses", C.ABS_DEFAULT_STATUSES);
    ["DRAFT", "SUBMITTED", "RETURNED", "REJECTED", "APPROVED", "CANCELLED"].forEach((s) => {
      if (out.statuses.includes(s)) throw bad(`ABS bookings in status ${s} cannot qualify.`);
    });
    out.basis = pick(c.basis, C.ABS_BASES, "ABS basis");
    out.season_ids = idList(c.season_ids, "ABS seasons");
    out.stock_item_ids = idList(c.stock_item_ids, "Stock items");
    if (out.basis === "BOOKING_COUNT" && out.stock_item_ids.length) throw bad("Booking count cannot be filtered by item.");
  }
  if (method === "PER_UNIT" && ["SALES", "ABS"].includes(measure) && ["AMOUNT", "BOOKING_AMOUNT", "ADVANCE_RECEIVED"].includes(out.basis) && out.unit_size === 1) {
    throw bad("Per-unit on an amount needs a unit size (for example 1000 = per Rs 1,000).");
  }
  return out;
};

// what one "unit" of achievement is, for screens and statements
const unitOf = (measure, config) => {
  if (measure === "SALES") return config.basis === "QUANTITY" ? "QTY" : "INR";
  if (measure === "COLLECTION") return "INR";
  if (measure === "VISITS") return "VISITS";
  if (measure === "NEW_DISTRIBUTOR") return "DISTRIBUTORS";
  if (measure === "ABS") return ({ BOOKED_QTY: "QTY", BOOKING_AMOUNT: "INR", ADVANCE_RECEIVED: "INR", BOOKING_COUNT: "BOOKINGS" })[config.basis];
  return "";
};

module.exports = { validateConfig, unitOf };

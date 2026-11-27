// Additional Discount (ADR): all money maths, done on the server only.
// Rounding matches the existing React sales screen (round2 on each amount and on each GST part).
const { HttpError } = require("../../controllers/business-plan/bpHelpers");

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const r2 = (v) => Math.round((num(v) + Number.EPSILON) * 100) / 100;
const r3 = (v) => Math.round((num(v) + Number.EPSILON) * 1000) / 1000;
const r4 = (v) => Math.round((num(v) + Number.EPSILON) * 10000) / 10000;

// Rs per unit for a discount given as PERCENT (of the selling price) or AMOUNT (Rs per unit)
const perUnitOf = (type, value, baseRate) => (type === "PERCENT" ? r2((num(baseRate) * num(value)) / 100) : r2(value));

// Validates a requested / approved discount and returns the Rs per unit.
//   baseRate: selling price per unit, regular: regular discount per unit (0 today)
//   maxPct: hard cap from settings (null = none)
const discountPerUnit = ({ type, value, baseRate, regular = 0, maxPct = null, label = "Discount" }) => {
  if (!["PERCENT", "AMOUNT"].includes(type)) throw new HttpError(400, `${label}: type must be PERCENT or AMOUNT`);
  const v = num(value);
  if (!(v > 0)) throw new HttpError(400, `${label}: enter a discount greater than 0`);
  if (type === "PERCENT" && v >= 100) throw new HttpError(400, `${label}: the percentage must be below 100`);
  const base = num(baseRate);
  if (!(base > 0)) throw new HttpError(400, `${label}: the product has no selling price`);
  const pu = perUnitOf(type, v, base);
  if (!(pu > 0)) throw new HttpError(400, `${label}: the discount rounds to ₹0.00 per unit`);
  if (pu >= r2(base - num(regular))) {
    throw new HttpError(400, `${label}: ₹${pu.toFixed(2)} per unit is not below the price after regular discount (₹${r2(base - num(regular)).toFixed(2)})`);
  }
  if (maxPct !== null && maxPct !== undefined && maxPct > 0) {
    const pct = (pu / base) * 100;
    if (pct > maxPct + 1e-9) throw new HttpError(400, `${label}: ${r2(pct)}% is above the allowed maximum of ${maxPct}%`);
  }
  return pu;
};

// estimate shown on the request (qty x price after both discounts, GST on top)
const lineEstimate = ({ qty, baseRate, regular = 0, perUnit, gstPct = 0 }) => {
  const finalRate = r2(num(baseRate) - num(regular) - num(perUnit));
  const taxable = r2(num(qty) * finalRate);
  return {
    amount: r2(num(qty) * num(perUnit)),
    final_rate: finalRate,
    taxable,
    gst: r2((taxable * num(gstPct)) / 100),
  };
};

// A sales line at a given rate, with the line's own GST percentages
// (same formula as the existing sales screens: amount = qty x rate, each GST part round2).
const salesLineAt = ({ qty, rate, igst = 0, cgst = 0, sgst = 0 }) => {
  const amount = r2(num(qty) * num(rate));
  const igstAmount = r2((amount * num(igst)) / 100);
  const cgstAmount = r2((amount * num(cgst)) / 100);
  const sgstAmount = r2((amount * num(sgst)) / 100);
  return {
    amount,
    igst_amount: igstAmount,
    cgst_amount: cgstAmount,
    sgst_amount: sgstAmount,
    tax: r2(igstAmount + cgstAmount + sgstAmount),
    total_amount: r2(amount + igstAmount + cgstAmount + sgstAmount),
  };
};

// The values a sales line had before the server touched it (what the client added into the
// header totals). APK lines carry amount / total_amount only; React lines also carry GST parts.
const salesLineAsSent = (item) => {
  const qty = num(item.billed_qty);
  const amount = item.amount !== undefined && item.amount !== null && item.amount !== "" ? r2(item.amount) : r2(qty * num(item.rate));
  const part = (key, pctKey) =>
    item[key] !== undefined && item[key] !== null && item[key] !== "" ? r2(item[key]) : r2((amount * num(item[pctKey])) / 100);
  const igstAmount = part("igst_amount", "igst_percent");
  const cgstAmount = part("cgst_amount", "cgst_percent");
  const sgstAmount = part("sgst_amount", "sgst_percent");
  const total =
    item.total_amount !== undefined && item.total_amount !== null && item.total_amount !== ""
      ? r2(item.total_amount)
      : r2(amount + igstAmount + cgstAmount + sgstAmount);
  return {
    amount,
    igst_amount: igstAmount,
    cgst_amount: cgstAmount,
    sgst_amount: sgstAmount,
    tax: r2(total - amount),
    total_amount: total,
  };
};

const addDays = (iso, days) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Number(days || 0));
  return d.toISOString().slice(0, 10);
};

const daysBetween = (fromIso, toIso) =>
  Math.round((new Date(`${toIso}T00:00:00Z`).getTime() - new Date(`${fromIso}T00:00:00Z`).getTime()) / 86400000);

const fmtMoney = (n) => `₹${num(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtQty = (n) => String(r3(n));

module.exports = { num, r2, r3, r4, perUnitOf, discountPerUnit, lineEstimate, salesLineAt, salesLineAsSent, addDays, daysBetween, fmtMoney, fmtQty };

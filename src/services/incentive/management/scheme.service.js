// services/incentive/management/scheme.service.js — NEW (Incentive Management, Dec 2026)
// Create Scheme, Active & Upcoming Schemes (lifecycle, duplicate, new version) and Assignment,
// with the prototype's fields, labels and rules (views-incentive.js / api.js) on your database.
// Rules a scheme's calculation uses are stored in an immutable version (incentive_scheme_versions):
//   * a Draft scheme edits its version 1 in place (prototype: only Draft schemes are editable);
//   * "New Version" opens a DRAFT version while the current version keeps running (plan section 7);
//     "Publish" makes that draft the current version. Calculations keep the version they used.
const db = require("../../../config/db");
const M = require("../../../models/incentive/management/scheme.model");
const A = require("../../../models/incentive/incentiveApproval.model");
const batch1Schemes = require("../schemeService");
const C = require("../incentiveConstants");
const V = require("./constants");
const P = require("../periodService");
const notify = require("./notify");
const { withTx, text, money, posInt, date, n } = require("./common");
const { bad, notFound, conflict, forbidden } = require("../incentiveError");
const { context, requireAny, INC } = require("./access");

const FREQ_BY_LABEL = Object.fromEntries(V.FREQUENCIES.map((f) => [f.label, f]));
const FREQ_LABEL = Object.fromEntries(V.FREQUENCIES.map((f) => [f.code, f.label]));
const COMBO_BY_LABEL = Object.fromEntries(V.COMBINATION_RULES.map((c) => [c.label, c.code]));
const COMBO_LABEL = Object.fromEntries(V.COMBINATION_RULES.map((c) => [c.code, c.label]));
const PERIOD_TYPE_OF = { MONTHLY: "MONTHLY", QUARTERLY: "QUARTERLY", YEARLY: "FINANCIAL_YEAR", SEASONAL: "CUSTOM", ONE_TIME: "CUSTOM" };
const V1_FREQ = { MONTHLY: "Monthly", QUARTERLY: "Quarterly", FINANCIAL_YEAR: "Yearly", CROP_SEASON: "Seasonal", CUSTOM: "One-Time" };
const ABS_ALLOWED = C.ABS_STATUSES.filter((s) => !["DRAFT", "SUBMITTED", "RETURNED", "REJECTED", "APPROVED", "CANCELLED"].includes(s));
const SLAB_METHODS = ["achievement-slab", "progressive-slab", "target-percentage", "team", "weighted"];
const pick = (v, list, name, dflt) => {
  if (v === undefined || v === null || v === "") { if (dflt !== undefined) return dflt; throw bad(`${name} is required.`); }
  if (!list.includes(v)) throw bad(`${name} must be one of: ${list.join(", ")}.`);
  return v;
};
const bool = (v) => v === true || v === 1 || v === "1" || v === "true";

// ---------------------------------------------------------------------- validation
const targetTypeCode = (label, name, { valueBased = false } = {}) => {
  const tt = V.ttResolve(label);
  if (!tt) throw bad(`${name}: unknown target type "${label}".`);
  if (tt.code === "TEAM") throw bad(`${name}: "Team Target" is calculated with the Team Target method; choose the team's target type there.`);
  if (!V.ttSelectable(tt)) throw bad(`${name}: ${tt.label} — ${tt.reason || V.NO_SOURCE}.`);
  if (valueBased && !tt.valueBased) throw bad(`${name}: Percentage of Value needs a target type measured in ₹ (Sales, Collection, Crop-Wise, Item-Wise, Overdue Recovery).`);
  return tt.code;
};

const validateSlabs = (raw, method) => {
  const rows = (Array.isArray(raw) ? raw : []).filter((s) => s && s.unit_type !== "milestone");
  if (!rows.length) throw bad("Add at least one achievement slab.");
  return rows.map((s, i) => {
    const min = money(s.min_pct, `Slab ${i + 1} Min %`, { allowNull: false });
    const max = s.max_pct === null || s.max_pct === undefined || s.max_pct === "" ? null : money(s.max_pct, `Slab ${i + 1} Max %`);
    if (max !== null && max <= min) throw bad(`Slab ${i + 1}: Max % must be above Min % (or blank for no upper limit).`);
    const amount = money(s.amount, `Slab ${i + 1} ${method === "progressive-slab" ? "rate %" : "award ₹"}`, { allowNull: false });
    return { min_pct: min, max_pct: max, label: text(s.label, `Slab ${i + 1} label`, { max: 80 }) || "", amount, unit_type: "pct", sort: i };
  });
};
const validateMilestones = (raw) => {
  const rows = (Array.isArray(raw) ? raw : []).filter((s) => s && s.unit_type === "milestone");
  if (!rows.length) throw bad("Add at least one milestone to the ladder.");
  return rows.map((s, i) => {
    const v = money(s.milestone_value, `Milestone ${i + 1} value`, { allowNull: false });
    if (!(v > 0)) throw bad(`Milestone ${i + 1}: value must be above 0.`);
    const label = text(s.reward_label || s.label, `Milestone ${i + 1} reward label`, { max: 120 }) || "";
    return { unit_type: "milestone", milestone_value: v, amount: money(s.amount, `Milestone ${i + 1} cash ₹`) || 0, label, reward_label: label, sort: i };
  });
};

/**
 * Validates the rule (method + config + slabs) from the prototype's form body.
 * @returns { method, cfg, slabs, milestones, usedTypes[] }
 */
const validateRule = async (conn, body, mapping) => {
  const rule = body.rule || {};
  const method = pick(rule.method, V.METHOD_IDS, "Calculation method");
  const meta = V.methodById(method);
  const c = rule.config || {};
  const cfg = {};
  const used = [];
  if (meta.target) {
    cfg.target_type = targetTypeCode(c.target_type, "Target type", { valueBased: method === "percentage" });
    used.push(cfg.target_type);
    const ex = Array.isArray(c.exclusions) ? c.exclusions.filter((x) => V.EXCLUSIONS.some((e) => e.id === x)) : [];
    cfg.exclusions = [...new Set(["gst", "unapproved", ...ex])]; // locked on (decision 9)
    if (["achievement-slab", "target-percentage"].includes(method)) cfg.amount_mode = pick(c.amount_mode, ["fixed", "percent_of_achievement"], "Amount mode", "fixed");
    if (method === "percentage") { cfg.rate_pct = money(c.rate_pct, "Rate % of achieved value", { allowNull: false }); if (!(cfg.rate_pct > 0) || cfg.rate_pct > 100) throw bad("Enter the rate % of achieved value (above 0, at most 100)."); }
    if (method === "fixed") {
      cfg.amount = money(c.amount, "Fixed ₹ on qualifying achievement", { allowNull: false });
      if (!(cfg.amount > 0)) throw bad("Enter the fixed ₹ amount.");
      cfg.min_achievement_pct = c.min_achievement_pct === undefined || c.min_achievement_pct === null || c.min_achievement_pct === "" ? 100 : money(c.min_achievement_pct, "Min achievement % to qualify");
    }
    if (method === "points") {
      cfg.point_step = c.point_step === undefined || c.point_step === null || c.point_step === "" ? 10 : Number(c.point_step);
      if (!Number.isInteger(cfg.point_step) || cfg.point_step < 1) throw bad("Point step must be a whole number of at least 1.");
      cfg.points_rate = money(c.points_rate, "Cash ₹ per point", { allowNull: false });
      if (!(cfg.points_rate > 0)) throw bad("Enter the cash ₹ per point.");
    }
  }
  if (method === "per-unit") {
    cfg.unit = pick(c.unit, V.PER_UNIT_UNITS.map((u) => u.id), "Unit");
    cfg.rate = money(c.rate, "₹ per unit", { allowNull: false });
    if (!(cfg.rate > 0)) throw bad("Enter the ₹-per-unit rate.");
    if (cfg.unit === "visits") {
      // blank by default; never applied unless configured (decisions 7 / 25)
      cfg.require_gps = bool(c.require_gps);
      cfg.min_duration = c.min_duration === undefined || c.min_duration === null || c.min_duration === "" ? null : money(c.min_duration, "Minimum duration (minutes)");
      cfg.max_per_party = c.max_per_party === undefined || c.max_per_party === null || c.max_per_party === "" ? null : Number(c.max_per_party);
      if (cfg.max_per_party !== null && (!Number.isInteger(cfg.max_per_party) || cfg.max_per_party < 1)) throw bad("Max visits per party must be a whole number of at least 1, or blank.");
      cfg.purpose = c.purpose ? pick(c.purpose, C.VISIT_PURPOSES, "Purpose filter") : null;
    }
    if (cfg.unit === "distributors") {
      const labels = Array.isArray(c.count_stages) ? c.count_stages : [];
      const stages = labels.map((l) => V.DISTRIBUTOR_STAGES.find((s) => s.label === l || s.code === l));
      if (stages.some((s) => !s)) throw bad("Unknown distributor stage.");
      const unsupported = stages.filter((s) => !s.supported).map((s) => s.label);
      if (unsupported.length) throw bad(`${unsupported.join(", ")}: ${V.NO_SOURCE} (decision 16).`);
      if (!stages.length) throw bad("Choose at least one distributor stage (Distributor Created or Distributor Approved).");
      cfg.count_stages = [...new Set(stages.map((s) => s.code))];
    }
    if (cfg.unit === "abs" || cfg.unit === "packets") {
      cfg.crop_id = c.crop_id ? posInt(c.crop_id, "Crop filter") : null;
      cfg.statuses = Array.isArray(c.statuses) && c.statuses.length ? [...new Set(c.statuses.map((s) => pick(s, ABS_ALLOWED, "ABS status counted")))] : [...C.ABS_DEFAULT_STATUSES];
    }
  }
  if (method === "milestone") {
    cfg.basis = pick(c.basis, ["count", "packets", "amount"], "Milestone basis", "count");
    cfg.crop_id = c.crop_id ? posInt(c.crop_id, "Crop filter") : null;
    cfg.milestone_mode = pick(c.milestone_mode, ["highest", "cumulative"], "Milestone mode", "highest");
  }
  if (method === "weighted") {
    const ws = Array.isArray(c.weights) ? c.weights : [];
    if (!ws.length) throw bad("Add at least one weighted target.");
    cfg.weights = ws.map((w, i) => {
      const code = targetTypeCode(w.target_type, `Weight row ${i + 1}`);
      const weight = money(w.weight, `Weight row ${i + 1} weight`, { allowNull: false });
      if (!(weight > 0)) throw bad(`Weight row ${i + 1}: weight must be above 0.`);
      return { target_type: code, weight };
    });
    if (new Set(cfg.weights.map((w) => w.target_type)).size !== cfg.weights.length) throw bad("Each target type can appear only once in the weights.");
    cfg.weights.forEach((w) => used.push(w.target_type));
    cfg.amount_mode = pick(c.amount_mode, ["fixed", "percent_of_achievement"], "Amount mode", "fixed");
  }
  if (method === "team") {
    cfg.team_target_type = targetTypeCode(c.team_target_type || c.target_type, "Team target type");
    used.push(cfg.team_target_type);
  }
  const slabs = SLAB_METHODS.includes(method) ? validateSlabs(body.slabs, method) : [];
  const milestones = method === "milestone" ? validateMilestones(body.slabs) : [];
  // target types that need a mapping
  for (const code of used) {
    const tt = V.ttByCode(code);
    if (tt.needs === "crops" && !mapping.cropIds.length) throw bad(`${tt.label} needs at least one crop in "Crop mapping".`);
    if (tt.needs === "products" && !mapping.itemIds.length) throw bad(`${tt.label} needs at least one product in "Item / product mapping".`);
  }
  if (cfg.crop_id && (await M.missingIds(conn, "crops", [cfg.crop_id])).length) throw bad("The crop filter is not in the crops master.");
  return { method, cfg, slabs, milestones, usedTypes: used };
};

const validateMapping = async (conn, body) => {
  const tts = (Array.isArray(body.target_types) ? body.target_types : []).map((t) => {
    const tt = V.ttResolve(t);
    if (!tt) throw bad(`Unknown target type "${t}".`);
    if (tt.source === "NONE") throw bad(`${tt.label}: ${V.NO_SOURCE}.`);
    return tt.code;
  });
  const cropIds = [...new Set((Array.isArray(body.crops) ? body.crops : []).map((cr) => Number(cr && typeof cr === "object" ? cr.id : cr)).filter((x) => Number.isInteger(x) && x > 0))];
  const itemIds = [...new Set((Array.isArray(body.products) ? body.products : []).map((p) => Number(p && typeof p === "object" ? (p.id || p.productId) : p)).filter((x) => Number.isInteger(x) && x > 0))];
  const missCrops = await M.missingIds(conn, "crops", cropIds);
  if (missCrops.length) throw bad(`Crops not in the crops master: ${missCrops.join(", ")}.`);
  const missItems = await M.missingIds(conn, "stock_items", itemIds);
  if (missItems.length) throw bad(`Products not in the product master: ${missItems.join(", ")}.`);
  return { targetTypes: [...new Set(tts)], cropIds, itemIds };
};

const validateBasics = (b, { partial = false } = {}) => {
  const out = {};
  if (!partial || b.name !== undefined) out.name = text(b.name, "Scheme name", { min: 3, max: 150 });
  if (!partial || b.category !== undefined) out.category = pick(b.category, V.CATEGORIES, "Category");
  if (!partial || b.type !== undefined) out.scheme_type = pick(b.type, V.SCHEME_TYPES, "Type", "Monetary");
  if (!partial || b.priority !== undefined) {
    const pr = b.priority === undefined || b.priority === null || b.priority === "" ? 50 : Number(b.priority);
    if (!Number.isInteger(pr) || pr < 1 || pr > 99) throw bad("Priority must be a whole number from 1 (highest) to 99.");
    out.priority = pr;
  }
  if (!partial || b.frequency !== undefined) {
    const f = FREQ_BY_LABEL[b.frequency || "Monthly"] || V.FREQUENCIES.find((x) => x.code === b.frequency);
    if (!f) throw bad(`Frequency must be one of: ${V.FREQUENCIES.map((x) => x.label).join(", ")}.`);
    if (!f.enabled) throw bad(`${f.label} frequency: ${f.reason} (decision 36).`);
    out.frequency = f.code;
    out.period_type = PERIOD_TYPE_OF[f.code];
  }
  if (!partial || b.reward_type !== undefined) out.reward_type = pick(b.reward_type, V.REWARD_TYPES, "Reward type", "Cash");
  if (!partial || b.start_date !== undefined) out.valid_from = date(b.start_date, "Start date", { allowNull: false });
  if (!partial || b.end_date !== undefined) out.valid_to = date(b.end_date, "End date");
  if (!partial || b.combination_rule !== undefined) out.combination_rule = COMBO_BY_LABEL[b.combination_rule || "Allow Multiple"] || pick(b.combination_rule, V.COMBINATION_RULES.map((c) => c.code), "Combination rule");
  if (!partial || b.max_combined !== undefined) { const v = money(b.max_combined, "Max combined ₹ / period"); out.max_combined = v ? v : null; }
  if (!partial || b.max_per_employee !== undefined) { const v = money(b.max_per_employee, "Max per employee ₹ / period"); out.max_per_employee = v ? v : null; }
  if (!partial || b.seasonal !== undefined) out.is_seasonal = bool(b.seasonal);
  if (!partial || b.season !== undefined) out.season_label = text(b.season, "Season label", { max: 60 });
  if (!partial || b.description !== undefined) out.description = text(b.description, "Description / internal note", { max: 1000 });
  if (out.currency && out.currency !== "INR") throw bad("Currency must be INR.");
  return out;
};
const checkDates = (s) => {
  if (s.valid_to && s.valid_to < s.valid_from) throw bad("End date cannot be before the start date.");
  if (["SEASONAL", "ONE_TIME"].includes(s.frequency) && !s.valid_to) throw bad(`${FREQ_LABEL[s.frequency]} schemes need an end date (the scheme's own start and end dates are its period).`);
};

// ---------------------------------------------------------------------- API shape (prototype schemeFull)
const ruleToApi = (version, mapping) => {
  if (!version) return { rule: null, slabs: [] };
  if (version.method !== "V2") {
    return { rule: { method: version.method, config: version.config }, slabs: [] };
  }
  const conf = version.config || {};
  const cfg = { ...(conf.cfg || {}) };
  if (cfg.target_type) cfg.target_type = (V.ttByCode(cfg.target_type) || {}).label || cfg.target_type;
  if (cfg.team_target_type) cfg.team_target_type = (V.ttByCode(cfg.team_target_type) || {}).label || cfg.team_target_type;
  if (Array.isArray(cfg.weights)) cfg.weights = cfg.weights.map((w) => ({ ...w, target_type: (V.ttByCode(w.target_type) || {}).label || w.target_type }));
  if (Array.isArray(cfg.count_stages)) cfg.count_stages = cfg.count_stages.map((c) => (V.DISTRIBUTOR_STAGES.find((s) => s.code === c) || {}).label || c);
  return { rule: { method: version.method_v2, config: cfg }, slabs: [...(conf.slabs || []), ...(conf.milestones || [])] };
};

const toApi = (s, { version = null, mapping = null, versions = [], assignmentCount = 0, draft = null } = {}) => {
  const isManaged = s.scheme_kind === "V2";
  const { rule, slabs } = ruleToApi(version, mapping);
  const m = mapping || { targetTypes: [], crops: [], products: [] };
  return {
    id: s.id, code: s.scheme_code, scheme_kind: s.scheme_kind, name: s.name,
    category: s.category || (isManaged ? null : "Sales"),
    type: s.scheme_type || (isManaged ? "Monetary" : "Monetary"),
    priority: s.priority === null ? 50 : s.priority,
    description: s.description || "",
    frequency: isManaged ? FREQ_LABEL[s.frequency] || s.frequency : V1_FREQ[s.period_type] || s.period_type,
    start_date: s.valid_from, end_date: s.valid_to, currency: s.currency || "INR", reward_type: s.reward_type || "Cash",
    combination_rule: COMBO_LABEL[s.combination_rule] || "Allow Multiple",
    max_combined: s.max_combined, max_per_employee: s.max_per_employee, seasonal: s.is_seasonal, season: s.season_label,
    status: V.SCHEME_STATUS_LABEL[s.status] || s.status,
    expired: !!(s.valid_to && s.valid_to < P.todayIst()),
    version: s.current_version, draft_version: s.draft_version,
    created_by: s.created_by, created_by_name: s.created_by_name, created_at: s.created_at, updated_at: s.updated_at,
    published_at: s.published_at, activated_at: s.activated_at, closed_at: s.closed_at, archived_at: s.archived_at,
    rule, slabs,
    targetTypes: m.targetTypes.map((t) => (V.ttByCode(t.code) || {}).label || t.code),
    crops: m.crops, products: m.products.map((p) => ({ id: p.id, productId: p.id, name: p.name, group: p.group })),
    versions, assignmentCount,
    draft: draft ? { version: draft.version, ...ruleToApi(draft, null) } : null,
    editable: isManaged && (s.status === "DRAFT" || !!s.draft_version),
    v1: !isManaged,
  };
};

const fullScheme = async (conn, s) => {
  const [version, mapping, versions, counts] = await Promise.all([
    M.getVersion(conn, s.id, s.current_version),
    s.scheme_kind === "V2" ? M.getMappings(conn, s.id, s.draft_version || s.current_version) : Promise.resolve(null),
    M.listVersions(conn, s.id),
    M.countActiveAssignments(conn, [s.id]),
  ]);
  const draft = s.draft_version ? await M.getVersion(conn, s.id, s.draft_version) : null;
  return toApi(s, { version, mapping, versions, assignmentCount: counts[s.id] || 0, draft });
};

// ---------------------------------------------------------------------- readable terms (NEW Dec 2026)
// What a scheme offers, written out from its stored rule, so the CRM and the APK show the same
// thing: [{ label, value }]. Built only from the configuration (nothing hard-coded per scheme).
const inr = (v) => `₹${Number(v || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const pctText = (v) => `${Number(v || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}%`;
const COMBO_TEXT = {
  "Allow Multiple": "Paid together with your other schemes.",
  "Restrict Duplicate": "Not paid twice for the same achievement when another scheme already pays it.",
  "Highest Only": "When several schemes apply, only the highest incentive is paid.",
  "Priority-Based": "When several schemes apply, the scheme with the better priority is paid.",
};
const schemeTerms = async (conn, api) => {
  const out = [];
  const add = (label, value) => { if (value !== null && value !== undefined && value !== "") out.push({ label, value: String(value) }); };
  const rule = api.rule || {};
  const cfg = rule.config || {};
  const method = rule.method;
  const meta = V.methodById(method);
  const cropName = async (id) => {
    if (!id) return null;
    const [[r]] = await conn.query("SELECT crop_name FROM crops WHERE id = ?", [id]);
    return r ? r.crop_name : `Crop ${id}`;
  };
  add("Calculation method", meta ? meta.label : method);
  if (cfg.target_type) add("Target type", cfg.target_type);
  if (cfg.team_target_type) add("Team target type", `${cfg.team_target_type} (your direct and indirect reports together)`);
  if (Array.isArray(cfg.weights) && cfg.weights.length) add("Weighted targets", cfg.weights.map((w) => `${w.target_type} × ${w.weight}`).join(" · "));
  const slabAmount = cfg.amount_mode === "percent_of_achievement" ? "% of the achieved value shown on the slab" : "fixed ₹ shown on the slab";
  switch (method) {
    case "fixed": {
      const min = cfg.min_achievement_pct === null || cfg.min_achievement_pct === undefined ? 100 : cfg.min_achievement_pct;
      add("Reward", `${inr(cfg.amount)} when achievement is ${pctText(min)} or more of the target`);
      add("Achievement required", `${pctText(min)} of the target`);
      break;
    }
    case "percentage": add("Reward", `${pctText(cfg.rate_pct)} of the achieved value`); break;
    case "points": add("Reward", `1 point for every ${cfg.point_step || 10}% achievement × ${inr(cfg.points_rate)} per point`); break;
    case "achievement-slab":
    case "target-percentage":
    case "weighted":
    case "team":
      add("Reward", `The slab your achievement % reaches pays the ${slabAmount}`);
      if ((api.slabs || []).length) add("Achievement required", `${pctText(Math.min(...api.slabs.map((x) => Number(x.min_pct) || 0)))} (lowest slab)`);
      break;
    case "progressive-slab":
      add("Reward", "Each slab band pays its rate % on the part of the target that falls inside the band");
      if ((api.slabs || []).length) add("Achievement required", `${pctText(Math.min(...api.slabs.map((x) => Number(x.min_pct) || 0)))} (first band)`);
      break;
    case "per-unit": {
      const unit = (V.PER_UNIT_UNITS.find((u) => u.id === cfg.unit) || {}).label || cfg.unit;
      add("Reward", `${inr(cfg.rate)} per ${unit}`);
      if (cfg.unit === "visits") {
        const c = [];
        if (cfg.require_gps) c.push("location (GPS) required");
        if (cfg.min_duration) c.push(`at least ${cfg.min_duration} minute(s)`);
        if (cfg.max_per_party) c.push(`at most ${cfg.max_per_party} per party`);
        if (cfg.purpose) c.push(`purpose: ${cfg.purpose}`);
        add("Visit conditions", c.join(" · ") || "verified visits");
      }
      if (cfg.unit === "distributors" && Array.isArray(cfg.count_stages)) add("Distributor stages counted", cfg.count_stages.join(", "));
      if (cfg.unit === "abs" || cfg.unit === "packets") {
        add("Crop filter", await cropName(cfg.crop_id));
        if (Array.isArray(cfg.statuses)) add("ABS statuses counted", cfg.statuses.map((x) => String(x).replaceAll("_", " ").toLowerCase()).join(", "));
      }
      break;
    }
    case "milestone":
      add("Reward", cfg.milestone_mode === "cumulative" ? "Every milestone you cross pays its reward (added together)" : "The highest milestone you cross pays its reward");
      add("Milestone basis", { count: "number of ABS bookings", packets: "ABS packets / bags", amount: "₹ value" }[cfg.basis] || cfg.basis);
      add("Crop filter", await cropName(cfg.crop_id));
      break;
    default: break;
  }
  if (Array.isArray(cfg.exclusions) && cfg.exclusions.length) {
    add("Not counted", cfg.exclusions.map((x) => (V.EXCLUSIONS.find((e) => e.id === x) || {}).label || x).map((l) => l.replace(/^Exclude /, "")).join(", "));
  }
  if (Number(api.max_per_employee) > 0) add("Maximum per employee", inr(api.max_per_employee));
  if (Number(api.max_combined) > 0) add("Maximum combined", inr(api.max_combined));
  add("Combination rule", `${api.combination_rule}${COMBO_TEXT[api.combination_rule] ? ` — ${COMBO_TEXT[api.combination_rule]}` : ""}`);
  add("Priority", api.priority);
  add("Reward type", api.reward_type);
  const f = V.FREQUENCIES.find((x) => x.label === api.frequency);
  if (f && f.note) add("Calculation periods", f.note);
  return out;
};

// The scheme as an assigned employee sees it: the LIVE (current) version only — never an open
// draft — without admin-only fields (versions, drafts, creator, assignment count), plus terms.
const employeeScheme = async (conn, s) => {
  const version = await M.getVersion(conn, s.id, s.current_version);
  const mapping = s.scheme_kind === "V2" ? await M.getMappings(conn, s.id, s.current_version) : null;
  const api = toApi(s, { version, mapping });
  ["versions", "draft", "draft_version", "editable", "assignmentCount", "created_by", "created_by_name", "created_at", "updated_at", "published_at", "activated_at", "closed_at", "archived_at"]
    .forEach((k) => { delete api[k]; });
  api.terms = await schemeTerms(conn, api);
  return api;
};

// ---------------------------------------------------------------------- reads
const listSchemes = async (req, q = {}) => {
  await context(req);
  const status = q.status && q.status !== "All" ? V.SCHEME_STATUS_CODE[q.status] || q.status : null;
  const rows = await M.listSchemes(db, { status, category: q.category || null, search: q.q ? String(q.q).slice(0, 100) : null });
  const counts = await M.countActiveAssignments(db, rows.map((r) => r.id));
  const out = [];
  for (const s of rows) {
    const version = await M.getVersion(db, s.id, s.current_version);
    const mapping = s.scheme_kind === "V2" ? await M.getMappings(db, s.id, s.draft_version || s.current_version) : null;
    out.push(toApi(s, { version, mapping, assignmentCount: counts[s.id] || 0 }));
  }
  return out;
};
const getScheme = async (req, id) => {
  await context(req);
  const s = await M.getScheme(db, posInt(id, "Scheme"));
  if (!s) throw notFound("Scheme");
  const full = await fullScheme(db, s);
  // NEW (Dec 2026): readable terms of the current rule (same as employees see in the APK)
  full.terms = await schemeTerms(db, full);
  return full;
};
const getSchemeRow = async (conn, id, opts) => {
  const s = await M.getScheme(conn, posInt(id, "Scheme"), opts);
  if (!s) throw notFound("Scheme");
  return s;
};

// ---------------------------------------------------------------------- create / edit
const createScheme = async (req) => {
  const ctx = await context(req);
  requireAny(ctx, [INC.CREATE], "Only users with Create Incentive Schemes can create schemes.");
  const b = req.body || {};
  const basics = validateBasics(b);
  checkDates(basics);
  return withTx(async (conn) => {
    const mapping = await validateMapping(conn, b);
    const rule = await validateRule(conn, b, mapping);
    const id = await M.insertScheme(conn, { ...basics, created_by: ctx.userId });
    await M.insertVersion(conn, { scheme_id: id, version: 1, method_v2: rule.method, version_status: "CURRENT", config: { method: rule.method, cfg: rule.cfg, slabs: rule.slabs, milestones: rule.milestones, target_types: mapping.targetTypes, crop_ids: mapping.cropIds, item_ids: mapping.itemIds }, formula_version: V.FORMULA_VERSION, note: "Initial draft created", created_by: ctx.userId });
    await M.replaceMappings(conn, id, 1, { ...mapping, weights: Object.fromEntries((rule.cfg.weights || []).map((w) => [w.target_type, w.weight])) });
    await A.audit(conn, { entityType: "SCHEME", entityId: id, action: "MGMT_CREATE", actorId: ctx.userId, detail: { basics, rule, mapping } });
    return fullScheme(conn, await M.getScheme(conn, id));
  });
};

const updateScheme = async (req, id) => {
  const ctx = await context(req);
  requireAny(ctx, [INC.EDIT], "Only users with Edit Incentive Schemes can edit schemes.");
  const b = req.body || {};
  return withTx(async (conn) => {
    const s = await getSchemeRow(conn, id, { lock: true });
    if (s.scheme_kind !== "V2") throw conflict("V1_SCHEME", "This scheme was created with the earlier scheme form and cannot be edited. Close or archive it, and create a new scheme instead.");
    if (s.status !== "DRAFT" && !s.draft_version) {
      throw conflict("SCHEME_NOT_EDITABLE", "Only Draft schemes can be edited in place. Use “New Version” to change a published scheme (no retrospective edits).");
    }
    const mapping = await validateMapping(conn, b);
    const rule = await validateRule(conn, b, mapping);
    let targetVersion = s.draft_version || 1;
    let note = "Draft rules updated";
    if (s.status === "DRAFT" && !s.draft_version) {
      const basics = validateBasics(b);
      checkDates(basics);
      const affected = await M.updateScheme(conn, s.id, basics, ctx.userId, s.row_version);
      if (affected !== 1) throw conflict("SCHEME_CHANGED", "This scheme was changed by someone else. Reload it.");
      targetVersion = s.current_version;
    } else note = `Draft version ${s.draft_version} rules updated (scheme details apply to every version and are not changed here)`;
    await M.replaceVersionRules(conn, { scheme_id: s.id, version: targetVersion, method_v2: rule.method, config: { method: rule.method, cfg: rule.cfg, slabs: rule.slabs, milestones: rule.milestones, target_types: mapping.targetTypes, crop_ids: mapping.cropIds, item_ids: mapping.itemIds }, formula_version: V.FORMULA_VERSION, note });
    await M.replaceMappings(conn, s.id, targetVersion, { ...mapping, weights: Object.fromEntries((rule.cfg.weights || []).map((w) => [w.target_type, w.weight])) });
    await A.audit(conn, { entityType: "SCHEME", entityId: s.id, action: "MGMT_UPDATE", actorId: ctx.userId, detail: { version: targetVersion, rule, mapping, note } });
    return fullScheme(conn, await M.getScheme(conn, s.id));
  });
};

// ---------------------------------------------------------------------- lifecycle
const LIFECYCLE = {
  publish: { codes: [INC.EDIT], from: ["DRAFT", "PAUSED"], to: "PUBLISHED" },
  activate: { codes: [INC.EDIT], from: ["PUBLISHED", "PAUSED", "DRAFT"], to: "ACTIVE" },
  resume: { codes: [INC.EDIT], from: ["PAUSED"], to: "ACTIVE" },
  pause: { codes: [INC.EDIT], from: ["ACTIVE", "PUBLISHED"], to: "PAUSED" },
  close: { codes: [INC.EDIT], from: ["DRAFT", "PUBLISHED", "ACTIVE", "PAUSED"], to: "CLOSED" },
  archive: { codes: [INC.DELETE], from: ["DRAFT", "PUBLISHED", "PAUSED", "CLOSED"], to: "ARCHIVED" },
};
const V1_ACTIONS = { activate: "activate", resume: "resume", pause: "pause", close: "close", archive: "archive" };

const changeStatus = async (req, id, action) => {
  const ctx = await context(req);
  const rule = LIFECYCLE[action];
  requireAny(ctx, rule.codes, action === "archive" ? "Only users with Delete Incentive Schemes can archive schemes." : "Only users with Edit Incentive Schemes can change a scheme's status.");
  const pre = await getSchemeRow(db, id);
  if (pre.scheme_kind !== "V2") {
    // Batch 1 schemes keep their own lifecycle rules (Batch 1 service, unchanged)
    if (!V1_ACTIONS[action]) throw conflict("V1_SCHEME", "This is a Batch 1 scheme; this action is not available for it.");
    await batch1Schemes.changeStatus(req, pre.id, V1_ACTIONS[action]);
    return getScheme(req, pre.id);
  }
  return withTx(async (conn) => {
    const s = await getSchemeRow(conn, id, { lock: true });
    // Publish with a pending draft version: the draft becomes the current version (the scheme
    // keeps running under its status; a Draft scheme becomes Published)
    if (action === "publish" && s.draft_version) {
      await M.setVersionStatus(conn, s.id, s.current_version, "SUPERSEDED");
      await M.setVersionStatus(conn, s.id, s.draft_version, "CURRENT");
      const fields = { current_version: s.draft_version, draft_version: null };
      if (s.status === "DRAFT") Object.assign(fields, { status: "PUBLISHED", published_by: ctx.userId, published_at: new Date() });
      if ((await M.updateScheme(conn, s.id, fields, ctx.userId, s.row_version)) !== 1) throw conflict("SCHEME_CHANGED", "This scheme was changed by someone else. Reload it.");
      await A.audit(conn, { entityType: "SCHEME", entityId: s.id, action: "MGMT_VERSION_PUBLISHED", actorId: ctx.userId, detail: { from_version: s.current_version, to_version: s.draft_version } });
      return fullScheme(conn, await M.getScheme(conn, s.id));
    }
    if (!rule.from.includes(s.status)) {
      const label = V.SCHEME_STATUS_LABEL[s.status];
      if (action === "archive" && s.status === "ACTIVE") throw conflict("SCHEME_STATUS", "Active schemes cannot be archived — close them first.");
      throw conflict("SCHEME_STATUS", `Scheme cannot be ${action === "activate" ? "activated" : `${action}d`} from status ${label}.`);
    }
    if (action === "archive") {
      const [[locked]] = await conn.query("SELECT COUNT(*) AS n FROM incentive_calculations WHERE scheme_id = ? AND status IN ('APPROVED','PAYOUT_SCHEDULED','PAID')", [s.id]);
      if (Number(locked.n)) throw conflict("SCHEME_LOCKED_RECORDS", `Scheme has ${locked.n} locked financial record(s) — archiving blocked.`);
    }
    if (["publish", "activate"].includes(action)) {
      const v = await M.getVersion(conn, s.id, s.current_version);
      if (!v || v.method !== "V2") throw conflict("SCHEME_NO_RULE", "The scheme has no calculation rule.");
    }
    const fields = { status: rule.to };
    if (action === "publish") Object.assign(fields, { published_by: ctx.userId, published_at: new Date() });
    if (rule.to === "ACTIVE") Object.assign(fields, { activated_by: ctx.userId, activated_at: new Date() });
    if (action === "close") Object.assign(fields, { closed_by: ctx.userId, closed_at: new Date() });
    if (action === "archive") Object.assign(fields, { archived_by: ctx.userId, archived_at: new Date() });
    if ((await M.updateScheme(conn, s.id, fields, ctx.userId, s.row_version)) !== 1) throw conflict("SCHEME_CHANGED", "This scheme was changed by someone else. Reload it.");
    await A.audit(conn, { entityType: "SCHEME", entityId: s.id, action: `MGMT_${action.toUpperCase()}`, actorId: ctx.userId, detail: { from: s.status, to: rule.to } });
    return fullScheme(conn, await M.getScheme(conn, s.id));
  });
};

const duplicateScheme = async (req, id) => {
  const ctx = await context(req);
  requireAny(ctx, [INC.CREATE], "Only users with Create Incentive Schemes can duplicate schemes.");
  return withTx(async (conn) => {
    const s = await getSchemeRow(conn, id);
    if (s.scheme_kind !== "V2") throw conflict("V1_SCHEME", "Batch 1 schemes cannot be duplicated here.");
    const v = await M.getVersion(conn, s.id, s.current_version);
    const mapping = await M.getMappings(conn, s.id, s.current_version);
    const newId = await M.insertScheme(conn, {
      name: `${s.name} (Copy)`.slice(0, 150), description: s.description, category: s.category, scheme_type: s.scheme_type, priority: s.priority,
      frequency: s.frequency, reward_type: s.reward_type, combination_rule: s.combination_rule, max_combined: s.max_combined,
      max_per_employee: s.max_per_employee, is_seasonal: s.is_seasonal, season_label: s.season_label, copied_from_scheme_id: s.id,
      period_type: s.period_type, valid_from: s.valid_from, valid_to: s.valid_to, created_by: ctx.userId,
    });
    await M.insertVersion(conn, { scheme_id: newId, version: 1, method_v2: v.method_v2, version_status: "CURRENT", config: v.config, formula_version: V.FORMULA_VERSION, note: `Copy of ${s.scheme_code} v${s.current_version}`, created_by: ctx.userId });
    await M.replaceMappings(conn, newId, 1, { targetTypes: mapping.targetTypes.map((t) => t.code), weights: Object.fromEntries(mapping.targetTypes.map((t) => [t.code, t.weight])), cropIds: mapping.crops.map((c) => c.id), itemIds: mapping.products.map((p) => p.id) });
    await A.audit(conn, { entityType: "SCHEME", entityId: newId, action: "MGMT_DUPLICATE", actorId: ctx.userId, detail: { copied_from: s.id } });
    return fullScheme(conn, await M.getScheme(conn, newId));
  });
};

const newVersion = async (req, id) => {
  const ctx = await context(req);
  requireAny(ctx, [INC.CREATE], "Only users with Create Incentive Schemes can create scheme versions.");
  return withTx(async (conn) => {
    const s = await getSchemeRow(conn, id, { lock: true });
    if (s.scheme_kind !== "V2") throw conflict("V1_SCHEME", "Batch 1 schemes cannot get an Incentive Management version.");
    if (s.status === "DRAFT") throw conflict("SCHEME_STATUS", "A Draft scheme is edited in place; New Version is for published schemes.");
    if (s.status === "ARCHIVED") throw conflict("SCHEME_STATUS", "Archived schemes cannot get a new version.");
    if (s.draft_version) throw conflict("DRAFT_VERSION_EXISTS", `Version ${s.draft_version} is already open as a draft. Edit or publish it first.`);
    const v = await M.getVersion(conn, s.id, s.current_version);
    const mapping = await M.getMappings(conn, s.id, s.current_version);
    const next = s.current_version + 1;
    await M.insertVersion(conn, { scheme_id: s.id, version: next, method_v2: v.method_v2, version_status: "DRAFT", config: v.config, formula_version: V.FORMULA_VERSION, note: `Version ${next} opened from v${s.current_version}`, created_by: ctx.userId });
    await M.replaceMappings(conn, s.id, next, { targetTypes: mapping.targetTypes.map((t) => t.code), weights: Object.fromEntries(mapping.targetTypes.map((t) => [t.code, t.weight])), cropIds: mapping.crops.map((c) => c.id), itemIds: mapping.products.map((p) => p.id) });
    if ((await M.updateScheme(conn, s.id, { draft_version: next }, ctx.userId, s.row_version)) !== 1) throw conflict("SCHEME_CHANGED", "This scheme was changed by someone else. Reload it.");
    await A.audit(conn, { entityType: "SCHEME", entityId: s.id, action: "MGMT_NEW_VERSION", actorId: ctx.userId, detail: { current: s.current_version, draft: next } });
    return fullScheme(conn, await M.getScheme(conn, s.id));
  });
};

// ---------------------------------------------------------------------- assignment
const assignmentToApi = (a) => ({
  id: a.id, scheme_id: a.scheme_id, scheme_code: a.scheme_code, scheme_name: a.scheme_name, employee_id: a.employee_id,
  employee_name: a.employee_name, desig: a.desig || "", hq: a.hq || "", department_id: a.department_id, job_role_id: a.job_role_id,
  effective_from: a.effective_from, effective_to: a.effective_to, status: a.status === "ACTIVE" ? "Active" : "Inactive",
  assigned_by: a.assigned_by, assigned_by_name: a.assigned_by_name, assigned_at: a.assigned_at, removed_at: a.removed_at,
});
const listAssignments = async (req, q = {}) => {
  const ctx = await context(req);
  if (!ctx.management) throw forbidden("You do not have permission to view scheme assignments.");
  const status = q.status ? (q.status === "Active" ? "ACTIVE" : q.status === "Inactive" ? "REMOVED" : null) : null;
  const rows = await M.listAssignments(db, {
    schemeId: q.scheme_id ? posInt(q.scheme_id, "Scheme") : null,
    employeeId: q.employee_id ? posInt(q.employee_id, "Employee") : null,
    status, employeeIds: ctx.scope.all ? null : ctx.scope.employeeIds,
  });
  return rows.map(assignmentToApi);
};

const assign = async (req, id) => {
  const ctx = await context(req);
  requireAny(ctx, [INC.EDIT], "Only users with Edit Incentive Schemes can assign schemes.");
  const b = req.body || {};
  const ids = Array.isArray(b.employee_ids) ? [...new Set(b.employee_ids.map(Number))] : [];
  if (!ids.length || ids.some((x) => !Number.isInteger(x) || x <= 0)) throw bad("employee_ids[] required");
  if (ids.length > 500) throw bad("At most 500 employees at a time.");
  const from = date(b.effective_from, "Effective from") || P.todayIst();
  const to = date(b.effective_to, "Effective to");
  if (to && to < from) throw bad("Effective to cannot be before Effective from.");
  return withTx(async (conn) => {
    const s = await getSchemeRow(conn, id, { lock: true });
    if (s.scheme_kind !== "V2") throw conflict("V1_SCHEME", "Batch 1 schemes use eligibility rules (previous scheme page), not assignments.");
    if (["CLOSED", "ARCHIVED"].includes(s.status)) throw conflict("SCHEME_STATUS", `A ${V.SCHEME_STATUS_LABEL[s.status]} scheme cannot be assigned.`);
    const [users] = await conn.query("SELECT id, is_active FROM users WHERE id IN (?)", [ids]);
    const active = new Set(users.filter((u) => Number(u.is_active) === 1).map((u) => Number(u.id)));
    const missing = ids.filter((x) => !active.has(x));
    if (missing.length) throw bad(`Not active employees: ${missing.join(", ")}.`);
    let added = 0;
    let reappointed = 0;
    for (const emp of ids) {
      if (await M.activeAssignment(conn, s.id, emp)) { reappointed += 1; continue; }
      const aid = await M.insertAssignment(conn, { scheme_id: s.id, employee_id: emp, effective_from: from, effective_to: to, assigned_by: ctx.userId });
      await notify.schemeAssigned(conn, { employeeId: emp, assignmentId: aid, schemeCode: s.scheme_code, schemeName: s.name, effectiveFrom: from });
      added += 1;
    }
    await A.audit(conn, { entityType: "SCHEME", entityId: s.id, action: "MGMT_ASSIGN", actorId: ctx.userId, detail: { employee_ids: ids, effective_from: from, effective_to: to, added, reappointed } });
    return { added, reappointed, scheme: await fullScheme(conn, await M.getScheme(conn, s.id)) };
  });
};

const removeAssignment = async (req, id) => {
  const ctx = await context(req);
  requireAny(ctx, [INC.EDIT], "Only users with Edit Incentive Schemes can remove assignments.");
  return withTx(async (conn) => {
    const a = await M.getAssignment(conn, posInt(id, "Assignment"), { lock: true });
    if (!a) throw notFound("Assignment");
    if (a.status !== "ACTIVE") throw conflict("ASSIGNMENT_STATUS", "This assignment is already inactive.");
    await M.removeAssignment(conn, a.id, ctx.userId);
    await A.audit(conn, { entityType: "ASSIGNMENT", entityId: a.id, action: "MGMT_ASSIGNMENT_REMOVED", actorId: ctx.userId, detail: { scheme_id: a.scheme_id, employee_id: a.employee_id } });
    return { ok: true };
  });
};

module.exports = {
  listSchemes, getScheme, getSchemeRow, createScheme, updateScheme, changeStatus, duplicateScheme, newVersion,
  listAssignments, assign, removeAssignment, toApi, fullScheme, FREQ_LABEL, COMBO_LABEL, ABS_ALLOWED,
  schemeTerms, employeeScheme,
};

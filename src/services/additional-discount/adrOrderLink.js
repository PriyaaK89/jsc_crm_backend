// NEW — Additional Discount (ADR): link to a real Sales Order that is still in approval.
//
// When the employee chooses "Sales Order" or "Existing Order" as the order link, the ADR
// stores the id of the actual transaction_approvals row (adr_requests.linked_approval_id)
// instead of a typed reference. A Sales Order is eligible only when ALL of these hold:
//   * transaction_type = 'SALES'
//   * created by the logged-in employee (ta.created_by)
//   * same party as the ADR (payload customer_ledger_id = adr party_ledger_id)
//   * status = 'PENDING' — i.e. still inside the Junior -> Dispatcher -> Senior workflow and
//     not yet approved by the Senior Accountant. RETURNED orders are excluded until the
//     employee resubmits them (resubmission sets them back to PENDING); APPROVED and
//     REJECTED orders are never eligible.
// The same check runs on the eligible list, on save (create / edit) and again on submit,
// so a forged or stale id is refused by the server. The ADR approval hierarchy and the
// discount calculation are not touched.
const db = require("../../config/db");
const { HttpError } = require("../../controllers/business-plan/bpHelpers");

const LINKABLE_TYPES = ["SALES_ORDER", "EXISTING_ORDER"];

const LEVEL_LABEL = {
  JUNIOR: "Junior Accountant",
  DISPATCHER: "Dispatcher",
  SENIOR: "Senior Accountant",
};

const parsePayload = (raw) => {
  try {
    let p = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (typeof p === "string") p = JSON.parse(p);
    return p && typeof p === "object" ? p : {};
  } catch (_) {
    return {};
  }
};

const num = (v) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

// the migration adds adr_requests.linked_approval_id; until it is applied, ADRs without a
// linked order keep working and linking an order is refused with a clear message.
let hasColumnCache = null;
const hasLinkColumn = async (runner = db) => {
  if (hasColumnCache === true) return true; // only "present" is cached; absent is re-checked
  try {
    const [[row]] = await runner.query(
      `SELECT COUNT(*) AS c FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'adr_requests' AND COLUMN_NAME = 'linked_approval_id'`,
    );
    hasColumnCache = Number(row && row.c) > 0 ? true : null;
  } catch (_) {
    hasColumnCache = null;
  }
  return hasColumnCache === true;
};

const stageOf = (row) => {
  const level = row.approval_level;
  const who = row.current_approver_name;
  return {
    stage_code: `PENDING_${level || "APPROVER"}`,
    stage_label: `Pending at ${LEVEL_LABEL[level] || level || "Approver"}${who ? ` (${who})` : ""}`,
  };
};

const shape = (row, partyName) => {
  const p = parsePayload(row.payload_json);
  const date = p.sales_date || p.order_date || p.voucher_date || null;
  return {
    approval_id: Number(row.id),
    order_no: row.order_no || p.order_no || `#${row.id}`,
    party_ledger_id: num(p.customer_ledger_id) || null,
    party_name: partyName || p.ledger_name || p.customer_name || "-",
    order_date: date ? String(date).slice(0, 10) : row.created_at ? String(row.created_at).slice(0, 10) : null,
    amount: num(p.grand_total) || num(p.total_amount) || num(p.net_amount),
    status: row.status,
    approval_level: row.approval_level,
    current_approver_name: row.current_approver_name || null,
    ...stageOf(row),
    submitted_at: row.created_at,
  };
};

const ROW_SELECT = `
  SELECT ta.id, ta.order_no, ta.status, ta.approval_level, ta.created_by, ta.transaction_type,
         ta.payload_json, ta.created_at, cu.name AS current_approver_name
  FROM transaction_approvals ta
  LEFT JOIN users cu ON cu.id = ta.current_approver_id`;

const partyName = async (runner, ledgerId) => {
  if (!ledgerId) return null;
  const [[l]] = await runner.query(`SELECT ledger_name FROM ledgers WHERE id = ?`, [ledgerId]);
  return l ? l.ledger_name : null;
};

/** eligible Sales Orders of the employee for one party (newest first) */
const listEligible = async ({ employeeId, partyLedgerId }, runner = db) => {
  const [rows] = await runner.query(
    `${ROW_SELECT}
     WHERE ta.transaction_type = 'SALES' AND ta.created_by = ? AND ta.status = 'PENDING'
     ORDER BY ta.created_at DESC, ta.id DESC
     LIMIT 500`,
    [employeeId],
  );
  const name = await partyName(runner, partyLedgerId);
  return rows
    .filter((r) => Number(parsePayload(r.payload_json).customer_ledger_id) === Number(partyLedgerId))
    .map((r) => shape(r, name));
};

/**
 * Throws an HttpError explaining why the order cannot be linked, otherwise returns the
 * shaped order. Used on save and on submit.
 */
const assertEligible = async ({ approvalId, employeeId, partyLedgerId }, runner = db) => {
  const id = Number(approvalId);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, "Select the Sales Order to link to this request");
  const [[row]] = await runner.query(`${ROW_SELECT} WHERE ta.id = ?`, [id]);
  if (!row || row.transaction_type !== "SALES") throw new HttpError(400, "The selected Sales Order was not found");
  if (Number(row.created_by) !== Number(employeeId)) {
    throw new HttpError(403, "You can link only a Sales Order that you created");
  }
  const p = parsePayload(row.payload_json);
  if (Number(p.customer_ledger_id) !== Number(partyLedgerId)) {
    throw new HttpError(400, `Sales Order ${row.order_no || `#${id}`} belongs to a different party`);
  }
  if (row.status === "RETURNED") {
    throw new HttpError(409, `Sales Order ${row.order_no || `#${id}`} has been returned for correction. Resubmit it before linking.`);
  }
  if (row.status === "APPROVED") {
    throw new HttpError(409, `Sales Order ${row.order_no || `#${id}`} is already approved by the Senior Accountant and can no longer be linked`);
  }
  if (row.status !== "PENDING") {
    throw new HttpError(409, `Sales Order ${row.order_no || `#${id}`} is ${String(row.status || "").toLowerCase()} and cannot be linked`);
  }
  return shape(row, await partyName(runner, partyLedgerId));
};

/**
 * Resolves the order-link fields of a save.
 *   linkType  : the request's order_link_type after this save
 *   approvalId: body.linked_approval_id (or the stored one)
 * Returns { linked_approval_id, order_reference, order } — linked fields are null for
 * PRE_ORDER / OTHER / no link (their free-text reference is kept as before).
 */
const resolveLink = async ({ linkType, approvalId, employeeId, partyLedgerId, reference }, runner = db) => {
  if (!LINKABLE_TYPES.includes(linkType)) {
    return { linked_approval_id: null, order_reference: reference || null, order: null, column: await hasLinkColumn(runner) };
  }
  if (!(await hasLinkColumn(runner))) {
    throw new HttpError(503, "Linking a Sales Order needs the database update 04_crm9_schema.sql. Please contact the administrator.");
  }
  const order = await assertEligible({ approvalId, employeeId, partyLedgerId }, runner);
  return { linked_approval_id: order.approval_id, order_reference: String(order.order_no).slice(0, 100), order, column: true };
};

/** the linked order as shown on the ADR detail / approval screens (any status) */
const linkedOrderView = async (approvalId, runner = db) => {
  const id = Number(approvalId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const [[row]] = await runner.query(`${ROW_SELECT} WHERE ta.id = ?`, [id]);
  if (!row) return null;
  const p = parsePayload(row.payload_json);
  const view = shape(row, await partyName(runner, num(p.customer_ledger_id)));
  if (row.status !== "PENDING") {
    const labels = {
      APPROVED: "Approved by Senior Accountant",
      REJECTED: "Rejected",
      RETURNED: "Returned for correction",
    };
    view.stage_code = row.status;
    view.stage_label = labels[row.status] || row.status;
  }
  return view;
};

module.exports = {
  LINKABLE_TYPES,
  hasLinkColumn,
  listEligible,
  assertEligible,
  resolveLink,
  linkedOrderView,
  _resetCache: () => {
    hasColumnCache = null;
  },
};

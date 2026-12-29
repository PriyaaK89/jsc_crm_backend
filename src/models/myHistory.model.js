// NEW — APK "My Order History": the logged-in employee's Credit Notes and the
// requests (Sales / Receipt / Credit Note) that are still inside the approval workflow.
// Reads only existing tables (credit_notes, transaction_approvals, ledgers, users);
// nothing is copied or written.
const db = require("../config/db");
const VC = require("../utils/voucherCancel"); // NEW (Dec 2026): cancelled vouchers

// payload_json is longtext; parse safely (also double-encoded JSON)
const parsePayload = (raw) => {
  try {
    let p = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (typeof p === "string") p = JSON.parse(p);
    return p && typeof p === "object" ? p : {};
  } catch (e) {
    return {};
  }
};

const parseList = (raw) => {
  try {
    let v = raw;
    if (typeof v === "string") v = JSON.parse(v);
    if (typeof v === "string") v = JSON.parse(v);
    return Array.isArray(v) ? v : [];
  } catch (e) {
    return [];
  }
};

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

// ---------------------------------------------------------------------------
// Credit notes created by the employee (final vouchers, like /my-receipts)
// ---------------------------------------------------------------------------
const getEmployeeCreditNoteHistory = async (employeeId, range, limit, offset) => {
  const where = ["cn.created_by = ?"];
  const params = [employeeId];
  if (range) {
    where.push("cn.credit_note_date >= ? AND cn.credit_note_date <= ?");
    params.push(range.from, range.to);
  }
  const whereSql = where.join(" AND ");

  const [rows] = await db.query(
    `SELECT cn.id,
            cn.voucher_no,
            DATE_FORMAT(cn.credit_note_date, '%Y-%m-%d') AS credit_note_date,
            cn.total_amount,
            CASE WHEN ${VC.cancelled("CREDIT_NOTE", "cn.id")} THEN 'CANCELLED' ELSE cn.status END AS status, -- CHANGED (Dec 2026)
            cn.narration,
            cn.customer_ledger_id,
            l.ledger_name AS party_name,
            s.voucher_no AS original_sale_no
     FROM credit_notes cn
     LEFT JOIN ledgers l ON l.id = cn.customer_ledger_id
     LEFT JOIN sales s ON s.id = cn.original_sale_id
     WHERE ${whereSql}
     ORDER BY cn.credit_note_date DESC, cn.id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );

  const [[{ total }]] = await db.query(
    `SELECT COUNT(*) AS total FROM credit_notes cn WHERE ${whereSql}`,
    params,
  );

  const [[stats]] = await db.query(
    `SELECT COUNT(*) AS total_credit_notes,
            COALESCE(SUM(cn.total_amount), 0) AS total_amount
     FROM credit_notes cn
     WHERE cn.created_by = ?
       AND cn.credit_note_date >= DATE_FORMAT(CURDATE(), '%Y-%m-01')
       AND cn.credit_note_date < DATE_ADD(DATE_FORMAT(CURDATE(), '%Y-%m-01'), INTERVAL 1 MONTH)
       AND cn.status <> 'CANCELLED' AND ${VC.active("CREDIT_NOTE", "cn.id")}`, // CHANGED (Dec 2026): cancelled ones are not counted
    [employeeId],
  );

  return {
    total: Number(total) || 0,
    stats: {
      credit_notes_this_month: Number(stats.total_credit_notes) || 0,
      amount_this_month: num(stats.total_amount),
    },
    rows: rows.map((r) => ({
      id: r.id,
      voucher_no: r.voucher_no,
      credit_note_date: r.credit_note_date,
      party_name: r.party_name || "-",
      customer_ledger_id: r.customer_ledger_id,
      original_sale_no: r.original_sale_no || null,
      total_amount: num(r.total_amount),
      status: r.status || "ACTIVE",
      narration: r.narration || "",
    })),
  };
};

// ---------------------------------------------------------------------------
// Requests still in the approval workflow
// ---------------------------------------------------------------------------
const REQUEST_TYPES = ["SALES", "RECEIPT", "CREDIT_NOTE"];
const OPEN_STATUSES = ["PENDING", "RETURNED"];

const LEVEL_LABEL = {
  JUNIOR: "Junior Accountant",
  DISPATCHER: "Dispatcher",
  SENIOR: "Senior Accountant",
};
const TYPE_LABEL = { SALES: "Sales Order", RECEIPT: "Receipt", CREDIT_NOTE: "Credit Note" };

/**
 * The real workflow position of one approval row.
 *   PENDING  -> "Pending at <level> (<approver>)"
 *   RETURNED -> to the employee: "Returned to You"
 *               to an approver:  "Returned to <level> (<name>) for correction"
 */
const describeStage = (row, employeeId) => {
  const level = row.approval_level;
  const levelLabel = LEVEL_LABEL[level] || level || "Approver";
  if (row.status === "RETURNED") {
    const toEmployee = Number(row.returned_to_user_id || row.current_approver_id) === Number(employeeId);
    if (toEmployee) {
      return {
        stage_code: "RETURNED_TO_YOU",
        stage_label: "Returned to You",
        awaiting: "You",
        action_required: true,
      };
    }
    const who = row.returned_to_name || row.current_approver_name;
    return {
      stage_code: "RETURNED_TO_APPROVER",
      stage_label: `Returned to ${levelLabel}${who ? ` (${who})` : ""} for correction`,
      awaiting: who || levelLabel,
      action_required: false,
    };
  }
  const who = row.current_approver_name;
  return {
    stage_code: `PENDING_${level || "APPROVER"}`,
    stage_label: `Pending at ${levelLabel}${who ? ` (${who})` : ""}`,
    awaiting: who || levelLabel,
    action_required: false,
  };
};

const getEmployeeRequestedOrders = async (employeeId, { type = null, limit = 20, offset = 0 } = {}) => {
  const types = type && REQUEST_TYPES.includes(type) ? [type] : REQUEST_TYPES;

  const [rows] = await db.query(
    `SELECT ta.id, ta.transaction_type, ta.order_no, ta.status, ta.approval_level,
            ta.current_approver_id, ta.returned_to_user_id, ta.returned_from_level,
            ta.current_status_message, ta.remarks, ta.created_at,
            ta.returned_at, ta.payload_json,
            cu.name AS current_approver_name,
            rt.name AS returned_to_name
     FROM transaction_approvals ta
     LEFT JOIN users cu ON cu.id = ta.current_approver_id
     LEFT JOIN users rt ON rt.id = ta.returned_to_user_id
     WHERE ta.created_by = ?
       AND ta.transaction_type IN (?)
       AND ta.status IN (?)
     ORDER BY ta.created_at DESC, ta.id DESC
     LIMIT ? OFFSET ?`,
    [employeeId, types, OPEN_STATUSES, limit, offset],
  );

  const [[{ total }]] = await db.query(
    `SELECT COUNT(*) AS total FROM transaction_approvals ta
     WHERE ta.created_by = ? AND ta.transaction_type IN (?) AND ta.status IN (?)`,
    [employeeId, types, OPEN_STATUSES],
  );

  const [countRows] = await db.query(
    `SELECT ta.transaction_type, ta.status,
            SUM(ta.status = 'RETURNED' AND COALESCE(ta.returned_to_user_id, ta.current_approver_id) = ?) AS returned_to_me,
            COUNT(*) AS c
     FROM transaction_approvals ta
     WHERE ta.created_by = ? AND ta.transaction_type IN (?) AND ta.status IN (?)
     GROUP BY ta.transaction_type, ta.status`,
    [employeeId, employeeId, REQUEST_TYPES, OPEN_STATUSES],
  );
  const counts = { SALES: 0, RECEIPT: 0, CREDIT_NOTE: 0, RETURNED_TO_YOU: 0, ALL: 0 };
  for (const c of countRows) {
    counts[c.transaction_type] = (counts[c.transaction_type] || 0) + Number(c.c);
    counts.ALL += Number(c.c);
    counts.RETURNED_TO_YOU += Number(c.returned_to_me) || 0;
  }

  // party names + amounts from the saved payloads
  const parsed = rows.map((r) => ({ r, p: parsePayload(r.payload_json) }));
  const ledgerIds = new Set();
  for (const { r, p } of parsed) {
    if (r.transaction_type === "RECEIPT") {
      for (const e of parseList(p.entries)) {
        const id = Number(e.ledger_id);
        if (Number.isInteger(id) && id > 0) ledgerIds.add(id);
      }
    } else {
      const id = Number(p.customer_ledger_id);
      if (Number.isInteger(id) && id > 0) ledgerIds.add(id);
    }
  }
  const names = {};
  if (ledgerIds.size) {
    const [ls] = await db.query(`SELECT id, ledger_name FROM ledgers WHERE id IN (?)`, [[...ledgerIds]]);
    ls.forEach((l) => (names[l.id] = l.ledger_name));
  }

  const items = parsed.map(({ r, p }) => {
    let partyName = "-";
    let amount = num(p.total_amount);
    let date = p.sales_date || p.order_date || p.receipt_date || p.credit_note_date || null;
    if (r.transaction_type === "RECEIPT") {
      const entries = parseList(p.entries);
      const list = [...new Set(entries.map((e) => names[Number(e.ledger_id)] || e.ledger_name).filter(Boolean))];
      partyName = list[0] || "-";
      if (list.length > 1) partyName = `${list[0]} +${list.length - 1} more`;
      if (!amount) amount = entries.reduce((a, e) => a + num(e.amount), 0);
    } else {
      partyName = names[Number(p.customer_ledger_id)] || p.ledger_name || p.customer_name || "-";
    }
    return {
      id: r.id,
      transaction_type: r.transaction_type,
      transaction_label: TYPE_LABEL[r.transaction_type] || r.transaction_type,
      order_no: r.order_no,
      party_name: partyName,
      amount,
      transaction_date: date ? String(date).slice(0, 10) : null,
      submitted_at: r.created_at,
      status: r.status,
      approval_level: r.approval_level,
      ...describeStage(r, employeeId),
      status_message: r.current_status_message || "",
      remarks: r.status === "RETURNED" ? r.remarks || "" : "",
      returned_at: r.returned_at || null,
    };
  });

  return { total: Number(total) || 0, counts, items };
};

module.exports = {
  getEmployeeCreditNoteHistory,
  getEmployeeRequestedOrders,
  describeStage,
  REQUEST_TYPES,
  OPEN_STATUSES,
  // crm10 — shared with the Day-End summary (models/dayEndSummary.model.js)
  parsePayload,
  parseList,
};

// Additional Discount (ADR): dashboard, reports, utilization, party history.
// Every report returns { columns: [{ key, label, type }], rows, totals } so React and the
// APK can render any report with one table component.
const db = require("../../config/db");
const { STATUS_LABEL } = require("../../services/additional-discount/adrConstants");

const num = (v) => Number(v || 0);
const r2 = (v) => Math.round((num(v) + Number.EPSILON) * 100) / 100;
const r3 = (v) => Math.round((num(v) + Number.EPSILON) * 1000) / 1000;

// base filter: scope (adrAccess.scopeSql) + dates on created_at + optional dims
const baseWhere = (scope, f = {}) => {
  const where = [scope.sql];
  const params = [...scope.params];
  if (f.date_from) {
    where.push("DATE(r.created_at) >= ?");
    params.push(f.date_from);
  }
  if (f.date_to) {
    where.push("DATE(r.created_at) <= ?");
    params.push(f.date_to);
  }
  if (f.party_ledger_id) {
    where.push("r.party_ledger_id = ?");
    params.push(f.party_ledger_id);
  }
  if (f.requested_by) {
    where.push("r.requested_by = ?");
    params.push(f.requested_by);
  }
  if (f.state) {
    where.push("l.state = ?");
    params.push(f.state);
  }
  if (f.stock_item_id) {
    where.push("EXISTS (SELECT 1 FROM adr_request_items fi WHERE fi.request_id = r.id AND fi.stock_item_id = ?)");
    params.push(f.stock_item_id);
  }
  return { sql: where.join(" AND "), params };
};

const FROM = `FROM adr_requests r
  LEFT JOIN ledgers l ON l.id = r.party_ledger_id
  LEFT JOIN users ru ON ru.id = r.requested_by`;

const hoursBetween = (a, b) => {
  if (!a || !b) return null;
  const t1 = new Date(String(a).replace(" ", "T")).getTime();
  const t2 = new Date(String(b).replace(" ", "T")).getTime();
  if (!Number.isFinite(t1) || !Number.isFinite(t2) || t2 < t1) return null;
  return (t2 - t1) / 3600000;
};

// ---------------------------------------------------------------- dashboard
const dashboard = async (scope, f = {}, runner = db) => {
  const w = baseWhere(scope, f);
  const [[k]] = await runner.query(
    `SELECT COUNT(*) AS total,
            SUM(r.status = 'DRAFT') AS draft,
            SUM(r.status = 'PENDING_RSM') AS pending_rsm,
            SUM(r.status = 'PENDING_FINAL') AS pending_final,
            SUM(r.status = 'CLARIFICATION') AS clarification,
            SUM(r.status = 'APPROVED') AS approved,
            SUM(r.status = 'PARTIALLY_APPROVED') AS partially_approved,
            SUM(r.status = 'REJECTED') AS rejected,
            SUM(r.status = 'CANCELLED') AS cancelled,
            SUM(r.status = 'EXPIRED') AS expired,
            SUM(r.rsm_skipped = 1 AND r.status <> 'DRAFT') AS direct_to_final,
            COALESCE(SUM(CASE WHEN r.status <> 'DRAFT' THEN r.requested_discount_value ELSE 0 END), 0) AS requested_value,
            COALESCE(SUM(CASE WHEN r.status IN ('APPROVED','PARTIALLY_APPROVED','EXPIRED') THEN r.approved_discount_value ELSE 0 END), 0) AS approved_value,
            COALESCE(SUM(r.utilized_discount_value), 0) AS utilized_value,
            COALESCE(SUM(CASE WHEN r.status IN ('APPROVED','PARTIALLY_APPROVED') THEN r.approved_discount_value - r.utilized_discount_value ELSE 0 END), 0) AS open_balance_value,
            COALESCE(SUM(CASE WHEN r.status = 'EXPIRED' THEN r.approved_discount_value - r.utilized_discount_value ELSE 0 END), 0) AS expired_unused_value,
            COALESCE(SUM(CASE WHEN r.status <> 'DRAFT' THEN r.gross_value ELSE 0 END), 0) AS gross_value
     ${FROM} WHERE ${w.sql}`,
    w.params,
  );
  const [decided] = await runner.query(
    `SELECT r.submitted_at, r.final_decided_at ${FROM} WHERE ${w.sql} AND r.final_decided_at IS NOT NULL AND r.submitted_at IS NOT NULL`,
    w.params,
  );
  const hours = decided.map((d) => hoursBetween(d.submitted_at, d.final_decided_at)).filter((x) => x !== null);
  const [soon] = await runner.query(
    `SELECT r.id, r.request_no, l.ledger_name AS party_name, r.valid_till, r.approved_discount_value - r.utilized_discount_value AS balance
     ${FROM} WHERE ${w.sql} AND r.status IN ('APPROVED','PARTIALLY_APPROVED') AND r.approved_discount_value > r.utilized_discount_value
     ORDER BY r.valid_till ASC LIMIT 5`,
    w.params,
  );
  const [recent] = await runner.query(
    `SELECT r.id, r.request_no, r.status, l.ledger_name AS party_name, ru.name AS requested_by_name,
            r.requested_discount_value, r.approved_discount_value, r.created_at
     ${FROM} WHERE ${w.sql} ORDER BY r.id DESC LIMIT 6`,
    w.params,
  );
  const decidedCount = num(k.approved) + num(k.partially_approved) + num(k.rejected) + num(k.expired);
  return {
    kpis: {
      total: num(k.total),
      draft: num(k.draft),
      pending_rsm: num(k.pending_rsm),
      pending_final: num(k.pending_final),
      clarification: num(k.clarification),
      approved: num(k.approved),
      partially_approved: num(k.partially_approved),
      rejected: num(k.rejected),
      cancelled: num(k.cancelled),
      expired: num(k.expired),
      direct_to_final: num(k.direct_to_final),
      requested_value: r2(k.requested_value),
      approved_value: r2(k.approved_value),
      utilized_value: r2(k.utilized_value),
      open_balance_value: r2(k.open_balance_value),
      expired_unused_value: r2(k.expired_unused_value),
      gross_value: r2(k.gross_value),
      approval_rate_pct: decidedCount ? r2(((num(k.approved) + num(k.partially_approved) + num(k.expired)) / decidedCount) * 100) : 0,
      utilization_pct: num(k.approved_value) ? r2((num(k.utilized_value) / num(k.approved_value)) * 100) : 0,
      avg_decision_hours: hours.length ? r2(hours.reduce((s, x) => s + x, 0) / hours.length) : null,
    },
    expiring_soon: soon.map((x) => ({ id: Number(x.id), request_no: x.request_no, party_name: x.party_name, valid_till: x.valid_till, balance: r2(x.balance) })),
    recent: recent.map((x) => ({ ...x, id: Number(x.id), status_label: STATUS_LABEL[x.status] || x.status, requested_discount_value: r2(x.requested_discount_value), approved_discount_value: r2(x.approved_discount_value) })),
  };
};

// "my work" counts for the menu badges
const myQueue = async ({ userId, canFinal }, runner = db) => {
  const [[a]] = await runner.query(`SELECT COUNT(*) AS c FROM adr_requests WHERE status = 'PENDING_RSM' AND rsm_user_id = ? AND requested_by <> ?`, [userId, userId]);
  const [[b]] = await runner.query(`SELECT COUNT(*) AS c FROM adr_requests WHERE status = 'PENDING_FINAL' AND requested_by <> ?`, [userId]);
  const [[c]] = await runner.query(`SELECT COUNT(*) AS c FROM adr_requests WHERE status = 'CLARIFICATION' AND requested_by = ?`, [userId]);
  const [[d]] = await runner.query(`SELECT COUNT(*) AS c FROM adr_requests WHERE status = 'DRAFT' AND requested_by = ?`, [userId]);
  return {
    pending_rsm_for_me: num(a.c),
    pending_final_for_me: canFinal ? num(b.c) : 0,
    clarification_for_me: num(c.c),
    my_drafts: num(d.c),
  };
};

// ---------------------------------------------------------------- utilization
const utilization = async (scope, f = {}, runner = db) => {
  const w = baseWhere(scope, f);
  const where = [w.sql, "r.status IN ('APPROVED','PARTIALLY_APPROVED','EXPIRED','CANCELLED')", "i.item_status IN ('APPROVED','MODIFIED')"];
  const params = [...w.params];
  if (f.only_open) where.push("r.status IN ('APPROVED','PARTIALLY_APPROVED') AND i.approved_qty > i.used_qty + i.reserved_qty");
  // free text: request no., party or product
  if (f.search) {
    where.push("(r.request_no LIKE ? OR l.ledger_name LIKE ? OR si.item_name LIKE ?)");
    const s = `%${f.search}%`;
    params.push(s, s, s);
  }
  const limit = f.limit || 50;
  const page = f.page || 1;
  const [[c]] = await runner.query(
    `SELECT COUNT(*) AS total FROM adr_request_items i JOIN adr_requests r ON r.id = i.request_id
     LEFT JOIN ledgers l ON l.id = r.party_ledger_id LEFT JOIN users ru ON ru.id = r.requested_by
     LEFT JOIN stock_items si ON si.id = i.stock_item_id
     WHERE ${where.join(" AND ")}`,
    params,
  );
  const [rows] = await runner.query(
    `SELECT i.id AS item_id, r.id AS request_id, r.request_no, r.status, l.ledger_name AS party_name, ru.name AS requested_by_name,
            si.item_name, i.approved_qty, i.approved_per_unit, i.approved_amount, i.used_qty, i.used_amount, i.reserved_qty,
            r.valid_from, r.valid_till
     FROM adr_request_items i
     JOIN adr_requests r ON r.id = i.request_id
     LEFT JOIN ledgers l ON l.id = r.party_ledger_id
     LEFT JOIN users ru ON ru.id = r.requested_by
     LEFT JOIN stock_items si ON si.id = i.stock_item_id
     WHERE ${where.join(" AND ")}
     ORDER BY r.valid_till DESC, r.id DESC, i.line_no ASC
     LIMIT ? OFFSET ?`,
    [...params, limit, (page - 1) * limit],
  );
  const total = num(c.total);
  return {
    rows: rows.map((x) => {
      const bal = r3(num(x.approved_qty) - num(x.used_qty) - num(x.reserved_qty));
      return {
        item_id: Number(x.item_id),
        request_id: Number(x.request_id),
        request_no: x.request_no,
        status: x.status,
        status_label: STATUS_LABEL[x.status] || x.status,
        party_name: x.party_name,
        requested_by_name: x.requested_by_name,
        item_name: x.item_name,
        approved_qty: r3(x.approved_qty),
        discount_per_unit: r2(x.approved_per_unit),
        approved_amount: r2(x.approved_amount),
        used_qty: r3(x.used_qty),
        used_amount: r2(x.used_amount),
        reserved_qty: r3(x.reserved_qty),
        balance_qty: Math.max(0, bal),
        balance_amount: r2(Math.max(0, bal) * num(x.approved_per_unit)),
        utilization_pct: num(x.approved_qty) ? r2((num(x.used_qty) / num(x.approved_qty)) * 100) : 0,
        valid_from: x.valid_from,
        valid_till: x.valid_till,
      };
    }),
    pagination: { page, limit, total, total_pages: Math.max(1, Math.ceil(total / limit)) },
  };
};

// sales lines that used a request (reserved, consumed, released)
const utilizationOfRequest = async (requestId, runner = db) => {
  const [rows] = await runner.query(
    `SELECT u.id, u.request_item_id, si.item_name, u.source, u.approval_id, ta.order_no, u.order_line_no,
            u.sale_id, u.sales_item_id, u.voucher_no, u.status, u.qty, u.gross_rate, u.discount_per_unit,
            u.discount_amount, u.net_rate, u.gst_percent, u.gst_on_discount, u.order_date, u.created_at,
            u.consumed_at, u.released_at, u.release_reason, cu.name AS created_by_name
     FROM adr_utilizations u
     JOIN adr_request_items i ON i.id = u.request_item_id
     LEFT JOIN stock_items si ON si.id = i.stock_item_id
     LEFT JOIN transaction_approvals ta ON ta.id = u.approval_id
     LEFT JOIN users cu ON cu.id = u.created_by
     WHERE u.request_id = ?
     ORDER BY u.id ASC`,
    [requestId],
  );
  return rows.map((u) => ({
    ...u,
    id: Number(u.id),
    request_item_id: Number(u.request_item_id),
    approval_id: u.approval_id === null ? null : Number(u.approval_id),
    sale_id: u.sale_id === null ? null : Number(u.sale_id),
    sales_item_id: u.sales_item_id === null ? null : Number(u.sales_item_id),
    qty: r3(u.qty),
    gross_rate: r2(u.gross_rate),
    discount_per_unit: r2(u.discount_per_unit),
    discount_amount: r2(u.discount_amount),
    net_rate: r2(u.net_rate),
    gst_percent: r2(u.gst_percent),
    gst_on_discount: r2(u.gst_on_discount),
  }));
};

// the ADR lines of one posted sale (for the invoice: gross / additional discount / net)
const utilizationOfSale = async (saleId, runner = db) => {
  const [rows] = await runner.query(
    `SELECT u.sales_item_id, u.request_id, r.request_no, u.qty, u.gross_rate, u.discount_per_unit, u.discount_amount, u.net_rate
     FROM adr_utilizations u JOIN adr_requests r ON r.id = u.request_id
     WHERE u.sale_id = ? AND u.status = 'CONSUMED' ORDER BY u.sales_item_id`,
    [saleId],
  );
  return rows.map((u) => ({
    sales_item_id: Number(u.sales_item_id),
    request_id: Number(u.request_id),
    request_no: u.request_no,
    qty: r3(u.qty),
    gross_rate: r2(u.gross_rate),
    discount_per_unit: r2(u.discount_per_unit),
    discount_amount: r2(u.discount_amount),
    net_rate: r2(u.net_rate),
  }));
};

// ---------------------------------------------------------------- party history
const partyHistory = async (partyId, scope, runner = db) => {
  const w = baseWhere(scope, { party_ledger_id: partyId });
  w.sql += " AND r.submitted_at IS NOT NULL"; // never-submitted drafts are not history
  const [[k]] = await runner.query(
    `SELECT COUNT(*) AS total,
            SUM(r.status IN ('APPROVED','PARTIALLY_APPROVED','EXPIRED')) AS approved,
            SUM(r.status = 'REJECTED') AS rejected,
            COALESCE(SUM(CASE WHEN r.status IN ('APPROVED','PARTIALLY_APPROVED','EXPIRED') THEN r.approved_discount_value ELSE 0 END), 0) AS approved_value,
            COALESCE(SUM(r.utilized_discount_value), 0) AS utilized_value
     ${FROM} WHERE ${w.sql}`,
    w.params,
  );
  const [rows] = await runner.query(
    `SELECT r.id, r.request_no, r.status, ru.name AS requested_by_name, r.reason_text, r.requested_discount_value,
            r.approved_discount_value, r.utilized_discount_value, r.valid_till, r.created_at,
            (SELECT GROUP_CONCAT(si.item_name ORDER BY i.line_no SEPARATOR ', ')
               FROM adr_request_items i LEFT JOIN stock_items si ON si.id = i.stock_item_id WHERE i.request_id = r.id) AS products
     ${FROM} WHERE ${w.sql}
     ORDER BY r.id DESC LIMIT 10`,
    w.params,
  );
  const [[p]] = await runner.query(`SELECT id, ledger_name, state, gst_no FROM ledgers WHERE id = ?`, [partyId]);
  return {
    party: p ? { id: Number(p.id), ledger_name: p.ledger_name, state: p.state, gst_no: p.gst_no } : null,
    kpis: { total: num(k.total), approved: num(k.approved), rejected: num(k.rejected), approved_value: r2(k.approved_value), utilized_value: r2(k.utilized_value) },
    rows: rows.map((x) => ({
      ...x,
      id: Number(x.id),
      status_label: STATUS_LABEL[x.status] || x.status,
      requested_discount_value: r2(x.requested_discount_value),
      approved_discount_value: r2(x.approved_discount_value),
      utilized_discount_value: r2(x.utilized_discount_value),
    })),
  };
};

// ---------------------------------------------------------------- reports
const REPORTS = {
  requests: "All requests",
  approved: "Approved requests",
  rejected: "Rejected requests",
  expired: "Expired requests",
  employee: "Employee-wise",
  party: "Party-wise",
  product: "Product-wise",
  state: "State-wise",
  utilization: "Utilization",
  approver: "Approver decisions",
  unused: "Unused approved discount (leakage)",
};

const col = (key, label, type = "text") => ({ key, label, type });
const LIST_COLS = [
  col("request_no", "Request"),
  col("created_at", "Date", "date"),
  col("requested_by_name", "Employee"),
  col("party_name", "Party"),
  col("state", "State"),
  col("status_label", "Status"),
  col("requested_discount_value", "Requested ₹", "money"),
  col("approved_discount_value", "Approved ₹", "money"),
  col("utilized_discount_value", "Used ₹", "money"),
  col("valid_till", "Valid till", "date"),
];

const sumCols = (rows, keys) => Object.fromEntries(keys.map((k) => [k, r2(rows.reduce((s, x) => s + num(x[k]), 0))]));

const listReport = async (w, statuses, extraCols = [], runner = db) => {
  const where = [w.sql];
  const params = [...w.params];
  if (statuses) {
    where.push("r.status IN (?)");
    params.push(statuses);
  } else where.push("r.status <> 'DRAFT'");
  const [rows] = await runner.query(
    `SELECT r.id, r.request_no, r.created_at, ru.name AS requested_by_name, l.ledger_name AS party_name, l.state,
            r.status, r.requested_discount_value, r.approved_discount_value, r.utilized_discount_value, r.valid_till,
            r.final_remarks, r.reason_text, (r.approved_discount_value - r.utilized_discount_value) AS unused_value
     ${FROM} WHERE ${where.join(" AND ")} ORDER BY r.id DESC LIMIT 2000`,
    params,
  );
  const out = rows.map((x) => ({
    ...x,
    id: Number(x.id),
    status_label: STATUS_LABEL[x.status] || x.status,
    requested_discount_value: r2(x.requested_discount_value),
    approved_discount_value: r2(x.approved_discount_value),
    utilized_discount_value: r2(x.utilized_discount_value),
    unused_value: r2(x.unused_value),
  }));
  return { columns: [...LIST_COLS, ...extraCols], rows: out, totals: sumCols(out, ["requested_discount_value", "approved_discount_value", "utilized_discount_value", "unused_value"]) };
};

const groupReport = async (w, groupSql, labelSql, labelName, runner = db) => {
  const [rows] = await runner.query(
    `SELECT ${groupSql} AS group_key, ${labelSql} AS label,
            COUNT(*) AS requests,
            SUM(r.status IN ('APPROVED','PARTIALLY_APPROVED','EXPIRED')) AS approved,
            SUM(r.status = 'REJECTED') AS rejected,
            SUM(r.status IN ('PENDING_RSM','PENDING_FINAL','CLARIFICATION')) AS pending,
            COALESCE(SUM(r.requested_discount_value), 0) AS requested_value,
            COALESCE(SUM(CASE WHEN r.status IN ('APPROVED','PARTIALLY_APPROVED','EXPIRED') THEN r.approved_discount_value ELSE 0 END), 0) AS approved_value,
            COALESCE(SUM(r.utilized_discount_value), 0) AS utilized_value
     ${FROM} WHERE ${w.sql} AND r.status <> 'DRAFT'
     GROUP BY ${groupSql}, ${labelSql}
     ORDER BY requested_value DESC`,
    w.params,
  );
  const out = rows.map((x) => ({
    group_key: x.group_key,
    label: x.label || "—",
    requests: num(x.requests),
    approved: num(x.approved),
    rejected: num(x.rejected),
    pending: num(x.pending),
    requested_value: r2(x.requested_value),
    approved_value: r2(x.approved_value),
    utilized_value: r2(x.utilized_value),
    utilization_pct: num(x.approved_value) ? r2((num(x.utilized_value) / num(x.approved_value)) * 100) : 0,
  }));
  return {
    columns: [
      col("label", labelName),
      col("requests", "Requests", "number"),
      col("approved", "Approved", "number"),
      col("rejected", "Rejected", "number"),
      col("pending", "Pending", "number"),
      col("requested_value", "Requested ₹", "money"),
      col("approved_value", "Approved ₹", "money"),
      col("utilized_value", "Used ₹", "money"),
      col("utilization_pct", "Used %", "percent"),
    ],
    rows: out,
    totals: sumCols(out, ["requests", "approved", "rejected", "pending", "requested_value", "approved_value", "utilized_value"]),
  };
};

const report = async (key, scope, f = {}, runner = db) => {
  const w = baseWhere(scope, f);
  switch (key) {
    case "requests":
      return listReport(w, null, [], runner);
    case "approved":
      return listReport(w, ["APPROVED", "PARTIALLY_APPROVED"], [], runner);
    case "rejected":
      return listReport(w, ["REJECTED"], [col("final_remarks", "Rejection remarks")], runner);
    case "expired":
      return listReport(w, ["EXPIRED"], [col("unused_value", "Unused ₹", "money")], runner);
    case "unused":
      return listReport(w, ["EXPIRED", "CANCELLED"], [col("unused_value", "Unused ₹", "money")], runner).then((rep) => {
        rep.rows = rep.rows.filter((x) => x.unused_value > 0);
        rep.totals = sumCols(rep.rows, ["requested_discount_value", "approved_discount_value", "utilized_discount_value", "unused_value"]);
        return rep;
      });
    case "employee":
      return groupReport(w, "r.requested_by", "ru.name", "Employee", runner);
    case "party":
      return groupReport(w, "r.party_ledger_id", "l.ledger_name", "Party", runner);
    case "state":
      return groupReport(w, "l.state", "l.state", "State", runner);
    case "product": {
      const [rows] = await runner.query(
        `SELECT i.stock_item_id, si.item_name, COUNT(*) AS lines,
                COALESCE(SUM(i.requested_qty), 0) AS requested_qty,
                COALESCE(SUM(CASE WHEN i.item_status IN ('APPROVED','MODIFIED') THEN i.approved_qty ELSE 0 END), 0) AS approved_qty,
                COALESCE(SUM(i.used_qty), 0) AS used_qty,
                COALESCE(SUM(i.requested_amount), 0) AS requested_value,
                COALESCE(SUM(CASE WHEN i.item_status IN ('APPROVED','MODIFIED') AND r.status IN ('APPROVED','PARTIALLY_APPROVED','EXPIRED') THEN i.approved_amount ELSE 0 END), 0) AS approved_value,
                COALESCE(SUM(i.used_amount), 0) AS used_value,
                SUM(i.item_status = 'REJECTED') AS rejected_lines
         FROM adr_request_items i
         JOIN adr_requests r ON r.id = i.request_id
         LEFT JOIN ledgers l ON l.id = r.party_ledger_id
         LEFT JOIN users ru ON ru.id = r.requested_by
         LEFT JOIN stock_items si ON si.id = i.stock_item_id
         WHERE ${w.sql} AND r.status <> 'DRAFT'
         GROUP BY i.stock_item_id, si.item_name
         ORDER BY requested_value DESC`,
        w.params,
      );
      const out = rows.map((x) => ({
        label: x.item_name,
        stock_item_id: Number(x.stock_item_id),
        lines: num(x.lines),
        rejected_lines: num(x.rejected_lines),
        requested_qty: r3(x.requested_qty),
        approved_qty: r3(x.approved_qty),
        used_qty: r3(x.used_qty),
        requested_value: r2(x.requested_value),
        approved_value: r2(x.approved_value),
        used_value: r2(x.used_value),
      }));
      return {
        columns: [
          col("label", "Product"),
          col("lines", "Lines", "number"),
          col("rejected_lines", "Rejected", "number"),
          col("requested_qty", "Req. qty", "number"),
          col("approved_qty", "Appr. qty", "number"),
          col("used_qty", "Used qty", "number"),
          col("requested_value", "Requested ₹", "money"),
          col("approved_value", "Approved ₹", "money"),
          col("used_value", "Used ₹", "money"),
        ],
        rows: out,
        totals: sumCols(out, ["lines", "rejected_lines", "requested_qty", "approved_qty", "used_qty", "requested_value", "approved_value", "used_value"]),
      };
    }
    case "utilization": {
      const u = await utilization(scope, { ...f, limit: 2000, page: 1 }, runner);
      return {
        columns: [
          col("request_no", "Request"),
          col("party_name", "Party"),
          col("item_name", "Product"),
          col("discount_per_unit", "₹/unit", "money"),
          col("approved_qty", "Appr. qty", "number"),
          col("used_qty", "Used qty", "number"),
          col("reserved_qty", "Reserved", "number"),
          col("balance_qty", "Balance", "number"),
          col("used_amount", "Used ₹", "money"),
          col("balance_amount", "Balance ₹", "money"),
          col("valid_till", "Valid till", "date"),
          col("status_label", "Status"),
        ],
        rows: u.rows,
        totals: sumCols(u.rows, ["approved_qty", "used_qty", "reserved_qty", "balance_qty", "used_amount", "balance_amount"]),
      };
    }
    case "approver": {
      const [rows] = await runner.query(
        `SELECT a.acted_by, ab.name AS approver, a.stage, a.status, a.acted_at, r.submitted_at
         FROM adr_approvals a
         JOIN adr_requests r ON r.id = a.request_id
         LEFT JOIN ledgers l ON l.id = r.party_ledger_id
         LEFT JOIN users ru ON ru.id = r.requested_by
         LEFT JOIN users ab ON ab.id = a.acted_by
         WHERE ${w.sql} AND a.acted_by IS NOT NULL AND a.status IN ('APPROVED','PARTIALLY_APPROVED','REJECTED','CLARIFICATION')`,
        w.params,
      );
      const groups = new Map();
      for (const x of rows) {
        const key = `${x.acted_by}-${x.stage}`;
        const g = groups.get(key) || { label: x.approver, stage: x.stage, decisions: 0, approved: 0, partially: 0, rejected: 0, clarifications: 0, hours: [] };
        g.decisions += 1;
        if (x.status === "APPROVED") g.approved += 1;
        if (x.status === "PARTIALLY_APPROVED") g.partially += 1;
        if (x.status === "REJECTED") g.rejected += 1;
        if (x.status === "CLARIFICATION") g.clarifications += 1;
        const h = hoursBetween(x.submitted_at, x.acted_at);
        if (h !== null) g.hours.push(h);
        groups.set(key, g);
      }
      const out = [...groups.values()].map((g) => ({
        label: g.label,
        stage: g.stage === "RSM" ? "RSM recommendation" : "Final approval",
        decisions: g.decisions,
        approved: g.approved,
        partially: g.partially,
        rejected: g.rejected,
        clarifications: g.clarifications,
        avg_hours: g.hours.length ? r2(g.hours.reduce((s, x) => s + x, 0) / g.hours.length) : null,
      }));
      return {
        columns: [
          col("label", "Approver"),
          col("stage", "Stage"),
          col("decisions", "Decisions", "number"),
          col("approved", "Approved", "number"),
          col("partially", "Partial", "number"),
          col("rejected", "Rejected", "number"),
          col("clarifications", "Clarifications", "number"),
          col("avg_hours", "Avg hours from submit", "number"),
        ],
        rows: out,
        totals: sumCols(out, ["decisions", "approved", "partially", "rejected", "clarifications"]),
      };
    }
    default:
      return null;
  }
};

module.exports = { REPORTS, dashboard, myQueue, utilization, utilizationOfRequest, utilizationOfSale, partyHistory, report };

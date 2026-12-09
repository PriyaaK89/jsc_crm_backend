// NEW (stock-ledger) — ledger status: Active / Deactivated / Deactivated (Defaulter)
//
//   ACTIVE       employees can submit Sale Orders
//   DEACTIVATED  no new Sale Orders / resubmissions
//   DEFAULTER    no new Sale Orders / resubmissions
//
// Blocked (backend):  new employee Sale Order, resubmission of a returned Sale Order
// Warning only:       approval of orders already pending, direct CRM sale, advance booking
// Existing orders and transactions are never cancelled or changed.
const STATUSES = ["ACTIVE", "DEACTIVATED", "DEFAULTER"];
const LABELS = {
  ACTIVE: "Active",
  DEACTIVATED: "Deactivated",
  DEFAULTER: "Deactivated (Defaulter)",
};

class LedgerStatusError extends Error {
  constructor(status, message, code, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

const normalize = (v) => {
  const s = String(v || "").trim().toUpperCase().replace(/[\s-]+/g, "_");
  if (s === "DEACTIVATE" || s === "INACTIVE") return "DEACTIVATED";
  if (s === "DEACTIVATE_AS_DEFAULTER" || s === "DEACTIVATED_DEFAULTER") return "DEFAULTER";
  return STATUSES.includes(s) ? s : null;
};

const labelOf = (s) => LABELS[s] || LABELS.ACTIVE;

const getStatus = async (conn, ledgerId) => {
  const [[row]] = await conn.query(
    `SELECT id, ledger_name, ledger_status, ledger_status_remarks, ledger_status_changed_at
     FROM ledgers WHERE id = ?`,
    [ledgerId],
  );
  if (!row) return null;
  const status = row.ledger_status || "ACTIVE";
  return {
    ledger_id: Number(row.id),
    ledger_name: row.ledger_name,
    ledger_status: status,
    ledger_status_label: labelOf(status),
    ledger_status_remarks: row.ledger_status_remarks || null,
    ledger_status_changed_at: row.ledger_status_changed_at || null,
    is_active: status === "ACTIVE",
  };
};

const blockedMessage = (s) =>
  `${s.ledger_name} is ${s.ledger_status_label}. New Sale Orders can be submitted only for Active ledgers.` +
  (s.ledger_status_remarks ? ` Reason: ${s.ledger_status_remarks}` : "");

// throws LEDGER_NOT_ACTIVE (422) unless the ledger is Active
const assertActiveForSaleOrder = async (conn, ledgerId) => {
  const s = await getStatus(conn, ledgerId);
  if (!s) throw new LedgerStatusError(404, "Customer ledger not found", "LEDGER_NOT_FOUND");
  if (!s.is_active) {
    throw new LedgerStatusError(422, blockedMessage(s), "LEDGER_NOT_ACTIVE", { ledgerStatus: s });
  }
  return s;
};

// null when Active, otherwise a warning object for the response
const warningFor = async (conn, ledgerId) => {
  if (!ledgerId) return null;
  const s = await getStatus(conn, ledgerId);
  if (!s || s.is_active) return null;
  return {
    ledger_id: s.ledger_id,
    ledger_status: s.ledger_status,
    ledger_status_label: s.ledger_status_label,
    message: `Warning: ${s.ledger_name} is ${s.ledger_status_label}.` +
      (s.ledger_status_remarks ? ` Reason: ${s.ledger_status_remarks}` : ""),
  };
};

// change the status (permission checked by the route); writes history in the same transaction
const changeStatus = async (conn, { ledgerId, status, remarks, userId, source = "CRM" }) => {
  const next = normalize(status);
  if (!next) throw new LedgerStatusError(400, "Status must be Active, Deactivated or Defaulter", "INVALID_STATUS");
  const text = remarks === undefined || remarks === null ? "" : String(remarks).trim();
  if (next !== "ACTIVE" && text.length < 3) {
    throw new LedgerStatusError(400, "Please enter the reason for deactivating this ledger", "REMARKS_REQUIRED");
  }
  if (text.length > 500) throw new LedgerStatusError(400, "Reason can be at most 500 characters", "REMARKS_TOO_LONG");

  const [[row]] = await conn.query(`SELECT id, ledger_status FROM ledgers WHERE id = ? FOR UPDATE`, [ledgerId]);
  if (!row) throw new LedgerStatusError(404, "Ledger not found", "LEDGER_NOT_FOUND");
  const prev = row.ledger_status || "ACTIVE";
  if (prev === next) {
    throw new LedgerStatusError(400, `The ledger is already ${labelOf(next)}`, "STATUS_UNCHANGED");
  }
  await conn.query(
    `UPDATE ledgers SET ledger_status = ?, ledger_status_changed_by = ?, ledger_status_changed_at = NOW(),
            ledger_status_remarks = ?
     WHERE id = ?`,
    [next, userId || null, text || null, ledgerId],
  );
  await conn.query(
    `INSERT INTO ledger_status_history (ledger_id, from_status, to_status, remarks, changed_by, source)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [ledgerId, prev, next, text || null, userId || null, source === "APK" ? "APK" : "CRM"],
  );
  return { ledger_id: Number(ledgerId), from_status: prev, ledger_status: next, ledger_status_label: labelOf(next) };
};

const history = async (conn, ledgerId) => {
  const [rows] = await conn.query(
    `SELECT h.id, h.from_status, h.to_status, h.remarks, h.source, h.created_at, u.name AS changed_by_name
     FROM ledger_status_history h LEFT JOIN users u ON u.id = h.changed_by
     WHERE h.ledger_id = ? ORDER BY h.id DESC`,
    [ledgerId],
  );
  return rows.map((r) => ({
    ...r,
    from_label: r.from_status ? labelOf(r.from_status) : null,
    to_label: labelOf(r.to_status),
  }));
};

module.exports = {
  STATUSES,
  LABELS,
  LedgerStatusError,
  normalize,
  labelOf,
  getStatus,
  assertActiveForSaleOrder,
  warningFor,
  changeStatus,
  history,
};

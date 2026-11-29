// Visit verification (React visit report).
//   PATCH /visits/:id/verification          { status: VERIFIED | NOT_VERIFIED, remarks? }
//   GET   /visits/:id/verification-history
// Who: Admin / Super Admin and users with VERIFY_VISIT (route middleware), for every employee.
// Every change is written to visit_verification_log (who, when, old -> new, remarks) in the
// same transaction as the status change. When a visit moves between "counted"
// (PENDING / VERIFIED) and "not counted" (NOT_VERIFIED), that day's attendance and daily
// salary are recalculated (services/attendanceRecalc.js) and the result is logged too.
const db = require("../config/db");
const { recalcDayAfterVisitVerification } = require("../services/attendanceRecalc");

const STATUSES = ["VERIFIED", "NOT_VERIFIED"];
const isCounted = (s) => s !== "NOT_VERIFIED";

exports.setVisitVerification = async (req, res) => {
  const visitId = Number(req.params.id);
  const status = String((req.body && req.body.status) || "").trim().toUpperCase();
  const remarksRaw = req.body && req.body.remarks;
  const remarks = remarksRaw === undefined || remarksRaw === null ? null : String(remarksRaw).trim().slice(0, 500) || null;
  const actorId = Number(req.user.id);

  if (!Number.isInteger(visitId) || visitId <= 0) {
    return res.status(400).json({ success: false, message: "Invalid visit id" });
  }
  if (!STATUSES.includes(status)) {
    return res.status(400).json({ success: false, message: "Status must be VERIFIED or NOT_VERIFIED" });
  }

  const conn = await db.getConnection();
  let committed = false;
  let visit = null;
  let logId = null;
  try {
    await conn.beginTransaction();
    const [[row]] = await conn.query(
      `SELECT id, user_id, verification_status, DATE_FORMAT(created_at, '%Y-%m-%d') AS visit_date
       FROM visits WHERE id = ? FOR UPDATE`,
      [visitId],
    );
    if (!row) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: "Visit not found" });
    }
    visit = row;
    if (Number(row.user_id) === actorId) {
      await conn.rollback();
      return res.status(403).json({ success: false, message: "You cannot verify your own visit" });
    }
    if (row.verification_status === status) {
      await conn.rollback();
      return res.json({
        success: true,
        message: `Visit is already ${status === "VERIFIED" ? "Verified" : "Not Verified"}`,
        data: { visit_id: visitId, verification_status: status, changed: false },
      });
    }

    await conn.query(
      `UPDATE visits
       SET verification_status = ?, verification_remarks = ?, verified_by = ?, verified_at = NOW()
       WHERE id = ?`,
      [status, remarks, actorId, visitId],
    );
    const [ins] = await conn.query(
      `INSERT INTO visit_verification_log
         (visit_id, visit_user_id, visit_date, old_status, new_status, remarks, changed_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [visitId, row.user_id, row.visit_date, row.verification_status, status, remarks, actorId],
    );
    logId = ins.insertId;
    await conn.commit();
    committed = true;
  } catch (err) {
    if (!committed) {
      try { await conn.rollback(); } catch (_) { /* ignore */ }
    }
    console.error("Visit verification error:", err);
    return res.status(500).json({ success: false, message: "Could not update the visit verification" });
  } finally {
    conn.release();
  }

  // attendance / salary of that day, only when the visit stopped or started counting
  let attendance = null;
  if (visit.user_id && visit.visit_date && isCounted(visit.verification_status) !== isCounted(status)) {
    try {
      attendance = await recalcDayAfterVisitVerification(Number(visit.user_id), visit.visit_date);
      await db.query(
        `UPDATE visit_verification_log
         SET attendance_id = ?, attendance_unit_before = ?, attendance_unit_after = ?,
             salary_regenerated = ?, recalculation_note = ?
         WHERE id = ?`,
        [
          attendance.attendance_id,
          attendance.unit_before,
          attendance.unit_after,
          attendance.salary_regenerated ? 1 : 0,
          String(attendance.note || "").slice(0, 255),
          logId,
        ],
      );
    } catch (e) {
      console.error("Attendance recalculation after verification failed:", e);
      attendance = { changed: false, note: "Attendance could not be recalculated (see server log)" };
    }
  }

  return res.json({
    success: true,
    message: `Visit marked as ${status === "VERIFIED" ? "Verified" : "Not Verified"}`,
    data: {
      visit_id: visitId,
      verification_status: status,
      changed: true,
      attendance,
    },
  });
};

exports.getVisitVerificationHistory = async (req, res) => {
  const visitId = Number(req.params.id);
  if (!Number.isInteger(visitId) || visitId <= 0) {
    return res.status(400).json({ success: false, message: "Invalid visit id" });
  }
  try {
    const [[visit]] = await db.query(
      `SELECT v.id, v.user_id, u.name AS employee_name, v.verification_status, v.verification_remarks,
              v.verified_by, vb.name AS verified_by_name,
              DATE_FORMAT(v.verified_at, '%Y-%m-%d %H:%i:%s') AS verified_at,
              DATE_FORMAT(v.created_at, '%Y-%m-%d %H:%i:%s') AS created_at
       FROM visits v
       LEFT JOIN users u ON u.id = v.user_id
       LEFT JOIN users vb ON vb.id = v.verified_by
       WHERE v.id = ?`,
      [visitId],
    );
    if (!visit) return res.status(404).json({ success: false, message: "Visit not found" });

    const [rows] = await db.query(
      `SELECT l.id, l.old_status, l.new_status, l.remarks, l.changed_by, u.name AS changed_by_name,
              DATE_FORMAT(l.changed_at, '%Y-%m-%d %H:%i:%s') AS changed_at,
              l.attendance_unit_before, l.attendance_unit_after, l.salary_regenerated, l.recalculation_note
       FROM visit_verification_log l
       LEFT JOIN users u ON u.id = l.changed_by
       WHERE l.visit_id = ?
       ORDER BY l.id DESC`,
      [visitId],
    );
    return res.json({ success: true, data: { visit, history: rows } });
  } catch (err) {
    console.error("Visit verification history error:", err);
    return res.status(500).json({ success: false, message: "Could not load the verification history" });
  }
};

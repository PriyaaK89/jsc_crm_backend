// NEW (crm10) — GET /day-end-summary?date=YYYY-MM-DD
// The logged-in employee's own activity for one day, shown on the APK Day Over screen.
// Marketing Department only (users.department_id, read from the database). The employee
// always comes from the login token; no other employee's data can be asked for.
const Summary = require("../models/dayEndSummary.model");
const { isMarketingDepartment } = require("../utils/marketingAccess");

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (s) => {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

exports.getDayEndSummary = async (req, res) => {
  try {
    const userId = Number(req.user && req.user.id);
    if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });

    const dept = await Summary.getDepartmentId(userId);
    if (!isMarketingDepartment(dept)) {
      return res.status(403).json({
        success: false,
        code: "NOT_MARKETING",
        message: "The day-end activity summary is available to the Marketing Department only.",
      });
    }

    const today = await Summary.today();
    const raw = String(req.query.date || "").trim();
    let day = today;
    if (raw) {
      if (!validDate(raw)) {
        return res.status(400).json({ success: false, code: "INVALID_DATE", message: "Date must be a valid date in YYYY-MM-DD format." });
      }
      if (raw > today) {
        return res.status(400).json({ success: false, code: "INVALID_DATE", message: "The summary cannot be shown for a future date." });
      }
      day = raw;
    }

    const data = await Summary.getSummary(userId, day);
    return res.status(200).json({ success: true, message: "Day-end summary fetched successfully", data });
  } catch (error) {
    console.error("getDayEndSummary Error:", error);
    return res.status(500).json({ success: false, message: "Could not load the day-end summary" });
  }
};

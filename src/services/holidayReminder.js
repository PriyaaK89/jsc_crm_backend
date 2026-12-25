// services/holidayReminder.js — NEW (Package X, Dec 2026)
// "Holiday tomorrow" notification: one day before every declared company holiday (a festival on a
// Sunday included - CHANGED 25 Dec; a normal Sunday is not in the calendar, so no reminder), every
// active employee gets a notification in the bell (beat_notifications, type
// HOL_REMINDER, ref_id = company_holidays.id) - the bell the CRM and the APK already read.
// Sent by the daily job (jobs/holidayReminder.cron.js, 10:00 IST) and right away when HR adds or
// moves a holiday to tomorrow after that time. Never sent twice for the same holiday and date.
const db = require("../config/db");

const istDate = (offsetDays = 0) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(Date.now() + offsetDays * 86400000));
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
};
const fmt = (ymd) => String(ymd || "").split("-").reverse().join("-");
const weekday = (ymd) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-IN", { weekday: "long", timeZone: "UTC" });
};

// notifies every active employee about the holidays on `holidayDate` (default: tomorrow in IST).
// Returns the number of notifications written. Never throws.
const sendHolidayReminders = async (holidayDate = istDate(1)) => {
  try {
    const [holidays] = await db.query(
      `SELECT id, holiday_name FROM company_holidays WHERE holiday_date = ? ORDER BY id`,
      [holidayDate],
    );
    let written = 0;
    for (const h of holidays) {
      const title = `Holiday tomorrow: ${h.holiday_name} (${fmt(holidayDate)})`.slice(0, 255);
      const message = `Tomorrow, ${weekday(holidayDate)} ${fmt(holidayDate)}, is a company holiday: ${h.holiday_name}. `
        + "To work on the holiday, tap this notification in the app to request permission (on the day itself it is also on the Attendance screen).";
      const [res] = await db.query(
        `INSERT INTO beat_notifications (user_id, plan_id, ref_id, type, title, message)
         SELECT u.id, NULL, ?, 'HOL_REMINDER', ?, ?
           FROM users u
          WHERE u.is_active = 1
            AND NOT EXISTS (SELECT 1 FROM beat_notifications bn
                             WHERE bn.user_id = u.id AND bn.plan_id IS NULL AND bn.ref_id = ?
                               AND bn.type = 'HOL_REMINDER' AND bn.title = ?)`,
        [h.id, title, message.slice(0, 1000), h.id, title],
      );
      written += res.affectedRows || 0;
    }
    if (written) console.log(`Holiday reminder: ${written} notifications for ${holidayDate}`);
    return written;
  } catch (err) {
    console.error("Holiday reminder error:", err.message);
    return 0;
  }
};

// after HR saves holidays: a holiday for TOMORROW is announced right away (the 10:00 job may have
// run already; before 10:00 the job would send the same notification - it is never sent twice)
const remindIfTomorrow = async (dates) => {
  const tomorrow = istDate(1);
  if ((dates || []).some((d) => String(d).slice(0, 10) === tomorrow)) await sendHolidayReminders(tomorrow);
};

module.exports = { sendHolidayReminders, remindIfTomorrow, istDate };

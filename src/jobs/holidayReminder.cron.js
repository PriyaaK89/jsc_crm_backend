// jobs/holidayReminder.cron.js — NEW (Package X, Dec 2026)
// Every day at 10:00 IST: notify every active employee about tomorrow's company holiday
// (not for holidays on a Sunday). See services/holidayReminder.js.
const cron = require("node-cron");
const { sendHolidayReminders } = require("../services/holidayReminder");

cron.schedule(
  "0 10 * * *",
  async () => {
    await sendHolidayReminders();
  },
  { timezone: "Asia/Kolkata" },
);

// utils/istDate.js — NEW (Dec 2026): today's date in India (Asia/Kolkata) as "YYYY-MM-DD".
// The attendance day is the Indian calendar day, whatever time zone the server or MySQL use.
// Same calculation as visit.controller getTodayVisit and the midnight auto-close job.
const todayIST = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

module.exports = { todayIST };

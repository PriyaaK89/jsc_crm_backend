// jobs/bellPush.job.js — NEW (Dec 2026)
// Every 15 seconds: push new bell notifications to the users' phones (services/bellPush.js).
const { runOnce } = require("../services/bellPush");

let running = false;
setInterval(async () => {
  if (running) return; // a slow run is never overlapped
  running = true;
  try {
    await runOnce();
  } finally {
    running = false;
  }
}, 15 * 1000).unref();

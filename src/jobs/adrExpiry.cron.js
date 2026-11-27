const cron = require("node-cron");
const { runDaily } = require("../services/additional-discount/adrExpiry.service");

/**
 * Additional Discount daily job (same pattern as reminderCron.js):
 *  - "expiring soon" notices (adr_settings.expiry_warning_days)
 *  - approvals past valid_till -> EXPIRED (unused balance can no longer be used)
 *  - RSM-stage requests re-routed when the reporting line changed
 * Runs every day at 00:20 server time. Safe to run more than once a day.
 */
cron.schedule("20 0 * * *", async () => {
  try {
    const r = await runDaily();
    console.log(`[ADR] daily job ${r.date}: warned ${r.warned}, expired ${r.expired}, re-routed ${r.rerouted}, errors ${r.errors.length}`);
    if (r.errors.length) console.error("[ADR] daily job errors:", r.errors);
  } catch (error) {
    console.error("[ADR] daily job failed:", error);
  }
});

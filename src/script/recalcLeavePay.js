// script/recalcLeavePay.js
//
// One-off: re-apply the "one paid leave day per month" rule to leave days whose
// daily salary was generated BEFORE this rule was deployed.
//
//   node src/script/recalcLeavePay.js                    dry run, current month
//   node src/script/recalcLeavePay.js --month=2026-11    dry run, that month
//   node src/script/recalcLeavePay.js --month=2026-11 --apply
//
// Run it from the backend folder, the one that holds .env and src/.
// The dry run only reads and prints what would change. --apply regenerates the
// daily salary of only those leave days, with the normal generateDailySalaryInternal().
// That function itself skips locked salary months and keeps Payment Hold edits.
// Nothing else is touched.
require("dotenv").config({ path: require("path").resolve(__dirname, "../../.env") });

const db = require("../config/db");
const LeavePay = require("../services/leavePay");

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const monthArg = (args.find((a) => a.startsWith("--month=")) || "").split("=")[1];

const pad = (n) => String(n).padStart(2, "0");
const now = new Date();
const month = monthArg || `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

(async () => {
  if (!/^\d{4}-\d{2}$/.test(month)) {
    console.error("Use --month=YYYY-MM");
    process.exit(1);
  }
  const { from, to } = LeavePay.monthBounds(`${month}-01`);
  const [y, m] = month.split("-").map(Number);
  console.log(`Leave pay check for ${from} .. ${to} (${apply ? "APPLY" : "dry run"})`);

  try {
    const [employees] = await db.query(
      `SELECT DISTINCT employee_id FROM emp_attendance
       WHERE attendance_date BETWEEN ? AND ?
         AND (status = 'leave' OR attendance_unit = 'leave')
       ORDER BY employee_id`,
      [from, to],
    );

    const toFix = [];
    for (const { employee_id } of employees) {
      const [[lock]] = await db.query(
        `SELECT salary_locked FROM emp_salary WHERE employee_id = ? AND month = ? AND year = ?`,
        [employee_id, m, y],
      );
      const locked = lock && Number(lock.salary_locked) === 1;

      const ordered = await LeavePay.getOrderedLeaveDays(employee_id, from);
      const paid = ordered.slice(0, LeavePay.PAID_LEAVE_DAYS_PER_MONTH).map((r) => r.leave_date);

      for (const r of ordered) {
        const [[sal]] = await db.query(
          `SELECT basic_salary FROM emp_salary_daily
           WHERE employee_id = ? AND salary_date = ?`,
          [employee_id, r.leave_date],
        );
        const shouldBePaid = paid.includes(r.leave_date);
        const current = sal ? Number(sal.basic_salary) : null;
        const isPaidNow = current !== null && current > 0;
        // a future leave day gets its salary row from the nightly job when the day comes
        const wrong = sal ? isPaidNow !== shouldBePaid : r.leave_date <= today;
        console.log(
          `  emp ${employee_id}  ${r.leave_date}  approved ${r.approved_at}  ` +
          `should be ${shouldBePaid ? "PAID" : "unpaid"}  now basic=${current === null ? "no row" : current}` +
          `${locked ? "  [month locked - skipped]" : wrong ? "  -> will regenerate" : ""}`,
        );
        if (!locked && wrong) toFix.push({ employee_id, date: r.leave_date });
      }
    }

    console.log(`\n${toFix.length} leave day(s) to regenerate.`);
    if (apply && toFix.length) {
      const { generateDailySalaryInternal } = require("../controllers/empAttendance.controller");
      for (const f of toFix) {
        try {
          await generateDailySalaryInternal(f.employee_id, f.date);
          console.log(`  regenerated emp ${f.employee_id} ${f.date}`);
        } catch (e) {
          console.error(`  FAILED emp ${f.employee_id} ${f.date}:`, e.sqlMessage || e.message);
        }
      }
      console.log("Done. Re-run the monthly salary generation for this month if it was already generated.");
    } else if (!apply) {
      console.log("Dry run only - nothing was changed. Add --apply to regenerate.");
    }
  } catch (e) {
    console.error("FAILED:", e.sqlMessage || e.message);
    process.exitCode = 1;
  } finally {
    await db.end();
  }
})();

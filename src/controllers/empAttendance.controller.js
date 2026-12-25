const Attendance = require("../models/empAttendance.model");
const { calculateAttendanceUnit } = require("../utils/attendanceCalculator");
const SalaryDaily = require("../models/empDailySalary.model");
const db = require("../config/db");
const { getUserAccess } = require("../models/permission.model"); // NEW (Dec 2026)
const { getHierarchyIds } = require("../controllers/rollingUser.controller");
const { uploadFileToMinio, getPresignedUrl } = require("../utils/fileUpload");
const userModal = require("../models/user.model")
const Holiday = require("../models/companyHoliday.model");
// NEW (Package X): on a declared non-Sunday holiday, attendance needs an approved permission request
const { holidayAttendanceBlock } = require("./holidayAttendance.controller");
const beatAttendance = require("./beatAttendance.controller");
const { parsePoint, isTruthyFlag } = require("../utils/geo");
const LeavePay = require("../services/leavePay"); // NEW — one paid leave day per month

// Odometer readings are exactly six digits (leading zeros allowed, e.g. "012345").
const ODOMETER_RE = /^\d{6}$/;
const hasValue = (v) => v !== undefined && v !== null && String(v).trim() !== "" &&
  String(v).trim() !== "null" && String(v).trim() !== "undefined";

const generateDailySalaryInternal = async (employeeId, date) => {
  const user = await SalaryDaily.getUserSalaryInfo(employeeId);
  console.log("USER =>", employeeId, user ? "found" : "NOT FOUND");
  if (!user) return;

  const attendance = await SalaryDaily.getAttendanceByDate(employeeId, date);
  console.log("ATTENDANCE =>", employeeId, date, attendance);
  if (!attendance) return;

  const year = new Date(date).getFullYear();
  const month = new Date(date).getMonth() + 1;

  // Check if month locked
  const [[lockedRow]] = await require("../config/db").query(
    `SELECT salary_locked FROM emp_salary 
     WHERE employee_id = ? AND month = ? AND year = ?`,
    [employeeId, month, year],
  );

  if (lockedRow && lockedRow.salary_locked === 1) return;

  /* ---------- NEW: Payment Hold awareness (fail-open) ---------- */
  // If an admin has edited or held SALARY/TA/DA for this date via the
  // Payment Hold screen, this regeneration must not silently overwrite
  // that decision with a fresh attendance-based calculation.
  // Wrapped so any failure here (missing table, bad data, DB hiccup)
  // can never block attendance submission or daily salary generation —
  // it just falls back to the normal freshly-calculated values.
  let holdByType = {};
  let existingSalaryRow = null;

  try {
    const [holdRows] = await db.query(
      `SELECT type, status FROM emp_payment_hold WHERE employee_id = ? AND salary_date = ?`,
      [employeeId, date]
    );
    holdRows.forEach((r) => (holdByType[r.type] = r));

    const [[row]] = await db.query(
      `SELECT basic_salary, travelling_allowance, daily_allowance_with_doc, daily_allowance_without_doc
     FROM emp_salary_daily WHERE employee_id = ? AND salary_date = ?`,
      [employeeId, date]
    );
    existingSalaryRow = row;
  } catch (error) {
    console.error(
      "PAYMENT HOLD CHECK FAILED =>", employeeId, date,
      error.sqlMessage || error.message
    );
    // fail-open: holdByType stays {}, existingSalaryRow stays null,
    // so the code below just uses the fresh attendance-based calculation
    // as if no hold existed — salary still generates.
  }
  /* --------------------------------------------------------------- */

  const daysInMonth = new Date(year, month, 0).getDate();

  const yearlySalary = Number(user.salary);
  const monthlySalary = yearlySalary / 12;
  const perDaySalary = monthlySalary / daysInMonth;

  let basicSalary = 0;

  // NEW — on an approved leave day TA, DA and expenses are always 0. Basic salary is
  // paid for ONE leave day per month: the leave that was approved first that month
  // (services/leavePay.js); every other leave day of the month earns basic 0.
  // The 'leave' row is always saved so the monthly sheet shows L and counts the leave.
  // A value an admin entered by hand in Payment Hold is still respected.
  const isLeaveDay =
    attendance.status === "leave" || attendance.attendance_unit === "leave";

  if (attendance.attendance_unit === "full") {
    basicSalary = perDaySalary;
  } else if (attendance.attendance_unit === "half") {
    basicSalary = perDaySalary * 0.5;
  } else if (["week_off", "holiday"].includes(attendance.attendance_unit)) {
    basicSalary = perDaySalary; // paid, no work required
  } else if (["absent", "leave"].includes(attendance.attendance_unit)) {
    basicSalary = 0;
    // Still continue — don't return early — so a ₹0 row gets saved
  }

  // NEW — the month's first approved leave day is paid basic salary
  if (isLeaveDay) {
    try {
      if (await LeavePay.isPaidLeaveDay(employeeId, date)) {
        basicSalary = perDaySalary;
        console.log("PAID LEAVE DAY =>", employeeId, date);
      } else {
        basicSalary = 0;
        console.log("UNPAID LEAVE DAY (paid leave of this month already used) =>", employeeId, date);
      }
    } catch (error) {
      // cannot tell which leave is the paid one: keep it unpaid, an admin can correct it
      basicSalary = 0;
      console.error("PAID LEAVE CHECK FAILED =>", employeeId, date, error.sqlMessage || error.message);
    }
  }

  /* ---------- Working Hours Format ---------- */
  const totalMinutes = attendance.working_minutes || 0;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const formattedWorkingHours = `${hours} hr ${minutes} min`;

  /* ---------- Travel & Daily Allowance ---------- */
  let travelAllowance = 0;
  // let dailyAllowance = 0;
  let dailyAllowanceWithDoc = 0;
  let dailyAllowanceWithoutDoc = 0;
  let totalReading = 0;

  // if (attendance.attendance_unit !== "week_off" && attendance.check_out_time && attendance.work_type !== "wfh") {
  if (!isLeaveDay && !["week_off", "holiday"].includes(attendance.attendance_unit) && attendance.check_out_time && attendance.work_type !== "wfh") {
    const startKm = Number(attendance.odometer_reading) || 0;
    const endKm = Number(attendance.day_over_odometer_reading) || 0;

    let travelledKm = endKm - startKm;

    if (travelledKm < 0) {
      travelledKm = 0;
    }

    totalReading = travelledKm;

    // Normalize vehicle type (prevents mismatch bugs)
    const vehicleType = (attendance.vehicle_type || "").toLowerCase();

    const rateMap = {
      two_wheeler: Number(user.two_wheeler_allowance_per_km) || 0,
      four_wheeler: Number(user.four_wheeler_allowance_per_km) || 0,
    };

    const perKmRate = rateMap[vehicleType] || 0;

    /* ---------- VALIDATION (No silent failure) ---------- */
    if (travelledKm > 0) {
      if (!vehicleType) {
        console.error(
          ` vehicle_type missing for employee ${employeeId} on ${date}`,
        );
      }

      if (!rateMap.hasOwnProperty(vehicleType)) {
        console.error(` Invalid vehicle_type: ${attendance.vehicle_type}`);
      }

      if (perKmRate === 0) {
        console.error(` Per KM rate is 0 for vehicle_type: ${vehicleType}`);
      }
    }

    //  Travel Allowance (ALWAYS FULL - as per your requirement)
    travelAllowance = travelledKm * perKmRate;

    //  Daily Allowance (ONLY for FULL DAY)
    if (
      // attendance.attendance_unit === "full" &&
      travelledKm >= (user.avg_travel_km_per_day || 0)
    ) {
      // dailyAllowance = Number(user.daily_allowance_with_doc) || 0;
      dailyAllowanceWithDoc = Number(user.daily_allowance_with_doc) || 0;
      dailyAllowanceWithoutDoc = Number(user.daily_allowance_without_doc) || 0;
    } else {
      // dailyAllowance = 0;
      dailyAllowanceWithDoc = 0;
      dailyAllowanceWithoutDoc = 0;
    }

    /* ---------- Debug Logs ---------- */
    console.log({
      employeeId,
      date,
      vehicleType,
      travelledKm,
      perKmRate,
      travelAllowance,
      dailyAllowanceWithDoc,
      dailyAllowanceWithoutDoc,
    });
  }

  /* ---------- NEW: Apply Payment Hold overrides ---------- *
   * Must run AFTER the attendance-driven calculation above and
   * BEFORE expenses/gross/net, so a held field is forced to 0 and
   * an edited-but-not-held field keeps its current stored value
   * instead of being replaced by the recalculated figure.
   */
  if (holdByType.SALARY) {
    basicSalary = holdByType.SALARY.status === "HOLD"
      ? 0
      : Number(existingSalaryRow?.basic_salary ?? basicSalary);
  }

  if (holdByType.TA) {
    travelAllowance = holdByType.TA.status === "HOLD"
      ? 0
      : Number(existingSalaryRow?.travelling_allowance ?? travelAllowance);
  }

  // if (holdByType.DA) {
  //   if (holdByType.DA.status === "HOLD") {
  //     dailyAllowanceWithDoc = 0;
  //     dailyAllowanceWithoutDoc = 0;
  //   } else {
  //     dailyAllowanceWithDoc = Number( existingSalaryRow?.daily_allowance_with_doc ?? dailyAllowanceWithDoc );
  //     dailyAllowanceWithoutDoc = Number( existingSalaryRow?.daily_allowance_without_doc ?? dailyAllowanceWithoutDoc );
  //   }
  // }

  if (holdByType.DA_WITH_DOC) {
    dailyAllowanceWithDoc = holdByType.DA_WITH_DOC.status === "HOLD" ? 0
      : Number(existingSalaryRow?.daily_allowance_with_doc ?? dailyAllowanceWithDoc);
  }

  if (holdByType.DA_WITHOUT_DOC) {
    dailyAllowanceWithoutDoc = holdByType.DA_WITHOUT_DOC.status === "HOLD" ? 0
      : Number(existingSalaryRow?.daily_allowance_without_doc ?? dailyAllowanceWithoutDoc);
  }

  /* ---------- Expense Calculation ---------- */

  let hotelExpense = 0;
  let otherExpense = 0;
  let busTrainTollExpense = 0;

  const [expenses] = await db.query(
    `
  SELECT
    expense_type,
    SUM(amount) as total
  FROM employee_expense_entries
  WHERE user_id = ?
    AND DATE(expense_date) = ?
    AND status = 'APPROVED'
    AND hold_status = 'UNHOLD'
  GROUP BY expense_type
  `,
    [employeeId, date]
  );

  for (const exp of expenses) {

    const amount = Number(exp.total) || 0;

    if (exp.expense_type === "HOTEL") {
      hotelExpense = amount;
    }

    if (exp.expense_type === "OTHER") {
      otherExpense = amount;
    }

    if (exp.expense_type === "BUS_TRAIN_TOLL") {
      busTrainTollExpense = amount;
    }
  }

  // NEW — no expenses are paid on an approved leave day
  if (isLeaveDay) {
    if (expenses.length) {
      console.log("LEAVE DAY => expenses not added to salary", employeeId, date, expenses);
    }
    hotelExpense = 0;
    otherExpense = 0;
    busTrainTollExpense = 0;
  }

  /* ---------- Final Salary ---------- */
  const grossSalary = basicSalary + travelAllowance + dailyAllowanceWithDoc +
    dailyAllowanceWithoutDoc + hotelExpense +
    otherExpense +
    busTrainTollExpense;
  const netSalary = grossSalary;

  try {
    await SalaryDaily.saveDailySalary([
      employeeId,
      date,
      attendance.attendance_unit,
      formattedWorkingHours,
      perDaySalary.toFixed(2),
      basicSalary.toFixed(2),
      travelAllowance.toFixed(2),
      dailyAllowanceWithDoc.toFixed(2),
      dailyAllowanceWithoutDoc.toFixed(2),

      hotelExpense.toFixed(2),
      otherExpense.toFixed(2),
      busTrainTollExpense.toFixed(2),
      totalReading.toFixed(2),

      grossSalary.toFixed(2),
      netSalary.toFixed(2),
    ]);
    console.log("SAVED OK =>", employeeId, date);

  } catch (error) {
    // console.error("SAVE FAILED =>", employeeId, date, err.sqlMessage);
    console.error("SAVE FAILED =>", employeeId, date, error.sqlMessage, error.message);
  }

};

// Add near the top of the controller, alongside other helpers
const isPastCheckInCutoff = (loginTime) => {
  // No login_time configured for this user -> don't block them
  if (!loginTime) return false;

  // mysql2 can return TIME columns either as "HH:MM:SS" strings
  // or as JS Date objects depending on your pool config — handle both
  let hh, mm, ss;
  if (loginTime instanceof Date) {
    hh = loginTime.getHours();
    mm = loginTime.getMinutes();
    ss = loginTime.getSeconds();
  } else {
    [hh, mm, ss] = String(loginTime).split(":").map(Number);
  }

  // "now" in IST regardless of server timezone
  const nowIST = new Date(
    new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" })
  );

  const cutoff = new Date(nowIST);
  cutoff.setHours(hh, mm, ss || 0, 0);

  return nowIST > cutoff;
};

const formatTimeTo12Hour = (timeStr) => {
  if (!timeStr) return "";

  const [hh, mm] = String(timeStr).split(":").map(Number);

  const period = hh >= 12 ? "PM" : "AM";
  let hour12 = hh % 12;
  if (hour12 === 0) hour12 = 12;

  // Show minutes only if non-zero, e.g. "9 AM" vs "9:30 AM"
  return mm === 0
    ? `${hour12} ${period}`
    : `${hour12}:${String(mm).padStart(2, "0")} ${period}`;
};

const deriveDayStatus = (row) => {
  if (row.attendance_unit === 'holiday') return 'holiday';
  if (row.status === 'leave') return 'leave';
  if (row.attendance_unit === 'absent') return 'absent';
  if (row.attendance_unit === 'half') return 'half_day';
  if (row.work_type === 'wfh') return 'wfh';
  if (row.work_type === 'office') return 'office';
  if (row.work_type === 'field') return 'present_field';
  return 'unmarked';
};



const getWorkingDaysInfo = async (month, year) => {
  const daysInMonth = new Date(year, month, 0).getDate();

  let sundays = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    if (new Date(year, month - 1, d).getDay() === 0) sundays++;
  }

  const holidays = await Holiday.countHolidaysExcludingSunday(month, year);

  return {
    daysInMonth,
    sundays,
    holidays,
    workingDays: daysInMonth - sundays - holidays,
  };
};

const MARKETING_DEPARTMENT_ID = 2;

const getEmployeeDepartmentId = async (employeeId) => {
  const [[row]] = await db.query(
    `SELECT department_id FROM users WHERE id = ?`,
    [employeeId]
  );
  return row ? row.department_id : null;
};

exports.markAttendance = async (req, res) => {
  try {
    const { status } = req.body;

    // Attendance is always marked for the logged-in employee (from the token). An
    // employee_id in the body is never trusted: if it names somebody else the request is refused.
    const employee_id = Number(req.user && req.user.id);
    if (!employee_id) { return res.status(401).json({ message: "Invalid or expired token" }); }
    if (hasValue(req.body.employee_id) && Number(req.body.employee_id) !== employee_id) {
      return res.status(403).json({ message: "You can mark attendance only for yourself" });
    }

    if (!status) { return res.status(400).json({ message: "Required fields missing" }); }

    // await autoClosePreviousDay(employee_id);
    const todayAttendance = await Attendance.getTodayAttendance(employee_id);

    /* ======================= LEAVE ======================= */
    // Leave can no longer be marked directly: it is applied as a leave request
    // (POST /leave-requests) and recorded in attendance only when it is approved.
    if (status === "leave") {
      return res.status(400).json({
        message: "Leave cannot be marked directly. Please apply for leave from Attendance > Leave; it is recorded once it is approved.",
        code: "LEAVE_REQUEST_REQUIRED",
      });
    }

    /* ======================= PRESENT ======================= */
    if (status === "present") {
      if (todayAttendance && todayAttendance.status === "leave") {
        return res.status(400).json({ message: "You are on approved leave today, so attendance cannot be marked." });
      }
      if (todayAttendance) { return res.status(400).json({ message: "Attendance already marked" }); }

      // NEW (Package X): company holiday (not a Sunday) -> only with an approved request
      const holidayBlock = await holidayAttendanceBlock(employee_id);
      if (holidayBlock) { return res.status(holidayBlock.status).json(holidayBlock.body); }

      const loginTime = await userModal.getEmployeeLoginTime(employee_id);

      // if (isPastCheckInCutoff(loginTime)) {
      //   return res.status(400).json({
      //     message: `You can mark attendance only up to ${formatTimeTo12Hour(loginTime)}. Please contact your reporting manager for a late check-in.`,
      //   });
      // }


      const {
        work_type, field_work_type, travel_mode, vehicle_type,
        public_transport, odometer_reading, visit_location,
        district, route,
        check_in_latitude, check_in_longitude, check_in_accuracy, check_in_device,
      } = req.body;

      if (!work_type) { return res.status(400).json({ message: "Work type required" }); }
      if (work_type === "field" && !field_work_type) { return res.status(400).json({ message: "Field work type required" }); }

      if (!["office", "field", "wfh"].includes(work_type)) {
        return res.status(400).json({
          message: "Invalid work type",
        });
      }
      if (work_type === "field" && travel_mode && !["public", "private", "company"].includes(travel_mode)) {
        return res.status(400).json({ message: "Invalid travel mode" });
      }

      if (work_type === "office") {
        const departmentId = await getEmployeeDepartmentId(employee_id);

        if (departmentId === MARKETING_DEPARTMENT_ID) {
          return res.status(400).json({
            message:
              "Marketing employees cannot mark attendance as Office Sitting. Please mark attendance as Field work.",
          });
        }
      }

      if (work_type === "field" && travel_mode === "private" && !odometer_reading) {
        return res.status(400).json({ message: "Odometer reading required" });
      }
      if (hasValue(odometer_reading) && !ODOMETER_RE.test(String(odometer_reading).trim())) {
        return res.status(400).json({ message: "Odometer reading must be exactly 6 digits (for example 012345)", code: "ODOMETER_INVALID" });
      }

      // Current GPS position is mandatory; a mocked (fake-GPS) location is refused
      const checkInPoint = parsePoint(check_in_latitude, check_in_longitude);
      if (!checkInPoint) {
        return res.status(400).json({
          message: "Your current location could not be captured. Please turn on GPS, allow location access and try again. Attendance cannot be submitted without your location.",
          code: "LOCATION_REQUIRED",
        });
      }
      if (isTruthyFlag(req.body.check_in_is_mocked)) {
        return res.status(400).json({
          message: "Your phone is using a mock (fake) location. Turn off any fake-GPS app or mock location setting and try again.",
          code: "MOCK_LOCATION",
        });
      }

      // ---- beat chosen in "Visit / Working Area" (field work only) ----
      // beat_id sent      -> must be today's planned / assigned beat of this employee
      // working_area_mode MANUAL -> typed area, saved as MANUAL
      // nothing sent (old APK)    -> saved exactly as before
      let beatToSave = null;
      if (work_type === "field") {
        const beatIdRaw = req.body.beat_id;
        const areaMode = String(req.body.working_area_mode || "").toUpperCase();
        if (beatIdRaw !== undefined && beatIdRaw !== null && beatIdRaw !== "") {
          if (req.user && req.user.id && Number(req.user.id) !== Number(employee_id)) {
            return res.status(403).json({ message: "You can select a beat only for your own attendance" });
          }
          try {
            beatToSave = await beatAttendance.validateAttendanceBeat(Number(employee_id), beatIdRaw);
          } catch (e) {
            if (e instanceof beatAttendance.HttpError) {
              return res.status(e.status).json({ message: e.message });
            }
            throw e;
          }
        } else if (areaMode === "MANUAL") {
          beatToSave = { beatId: null, scope: "MANUAL" };
        }
      }

      const attendanceId = await Attendance.createAttendance([
        employee_id,
        "present",
        null,
        work_type,
        field_work_type,
        travel_mode,
        vehicle_type,
        public_transport,
        hasValue(odometer_reading) ? String(odometer_reading).trim() : odometer_reading,
        visit_location,
        district,
        route,
        new Date(),          // check_in_time
        checkInPoint.lat,
        checkInPoint.lng,
        check_in_accuracy || null,
        check_in_device || null,
        null,
      ], beatToSave);

      if (req.files) {
        for (const field in req.files) {
          const file = req.files[field][0];

          const upload = await uploadFileToMinio(
            file,
            "attendance_photo"
          );

          await Attendance.saveAttendanceImage([
            attendanceId,                 // attendance_id
            field,                        // image_type
            process.env.MINIO_BUCKET || "test-crm",                 // storage_bucket
            upload.object_path,           // object_path
            upload.file_url,              // file_url
            file.mimetype,                // mime_type
            Math.ceil(file.size / 1024),  // file_size_kb
          ]);
        }
      }

      return res.json({ message: "Attendance marked successfully" });
    }

    /* ======================= DAY OVER ======================= */
    if (status === "day_over") {
      if (!todayAttendance || todayAttendance.status !== "present") {
        return res.status(400).json({
          message: "Present attendance required before day over",
        });
      }

      if (!todayAttendance.check_in_time) {
        return res.status(400).json({
          message: "Invalid attendance: check-in missing",
        });
      }

      if (todayAttendance.check_out_time) {
        return res.status(400).json({ message: "Day over already marked" });
      }

      const {
        day_over_odometer_reading, day_over_location,
        day_over_latitude, day_over_longitude, day_over_accuracy, day_over_device,
      } = req.body;

      if (todayAttendance.work_type === "field" && todayAttendance.travel_mode === "private" && !day_over_odometer_reading
      ) {
        return res.status(400).json({ message: "Odometer reading required" });
      }
      if (hasValue(day_over_odometer_reading)) {
        const endReading = String(day_over_odometer_reading).trim();
        if (!ODOMETER_RE.test(endReading)) {
          return res.status(400).json({ message: "Odometer reading must be exactly 6 digits (for example 012345)", code: "ODOMETER_INVALID" });
        }
        const startReading = todayAttendance.odometer_reading;
        if (hasValue(startReading) && /^\d+$/.test(String(startReading).trim()) &&
          Number(endReading) < Number(String(startReading).trim())) {
          return res.status(400).json({
            message: `Ending odometer reading (${endReading}) cannot be less than the starting reading (${String(startReading).trim()}).`,
            code: "ODOMETER_LESS_THAN_START",
          });
        }
      }

      // Current GPS position is mandatory; a mocked (fake-GPS) location is refused
      const dayOverPoint = parsePoint(day_over_latitude, day_over_longitude);
      if (!dayOverPoint) {
        return res.status(400).json({
          message: "Your current location could not be captured. Please turn on GPS, allow location access and try again. Day Over cannot be submitted without your location.",
          code: "LOCATION_REQUIRED",
        });
      }
      if (isTruthyFlag(req.body.day_over_is_mocked)) {
        return res.status(400).json({
          message: "Your phone is using a mock (fake) location. Turn off any fake-GPS app or mock location setting and try again.",
          code: "MOCK_LOCATION",
        });
      }

      if (!req.files?.day_over_selfie) {
        return res.status(400).json({ message: "Day over selfie required", });
      }

      if (todayAttendance.work_type === "field" && todayAttendance.travel_mode === "private" && !req.files?.day_over_odometer) {
        return res.status(400).json({ message: "Day over odometer image required", });
      }

      const checkIn = new Date(todayAttendance.check_in_time);
      const checkOut = new Date();
      const workingMinutes = Math.floor((checkOut - checkIn) / (1000 * 60));

      if (workingMinutes <= 0) {
        return res.status(400).json({
          message: "Invalid working hours calculation",
        });
      }

      // ================== NEW LOGIC START ==================

      // let totalVisits = 0;

      // if (todayAttendance.work_type === "field") {
      //   const [visitRows] = await db.query(
      //     // Not Verified visits do not count towards the 4-visit minimum
      //     `SELECT COUNT(*) as total  FROM visits  WHERE user_id = ?  AND DATE(created_at) = CURDATE()
      //        AND verification_status <> 'NOT_VERIFIED'`,
      //     [employee_id],
      //   );

      //   totalVisits = visitRows[0].total;
      // }

      // // Default calculation
      // let { unit, late } = calculateAttendanceUnit({
      //   checkInTime: todayAttendance.check_in_time,
      //   workingMinutes,
      // });

      // let message = "Day over marked successfully";
      // //  FORCE HALF DAY IF VISITS < 4
      // if (todayAttendance.work_type === "field" && totalVisits < 4) {
      //   unit = "half";
      //   message = `Day over marked successfully. Only ${totalVisits} visits completed. Minimum 4 required. Half day counted.`;
      // }

      // ================== NEW LOGIC END ==================

      let { unit, late } = calculateAttendanceUnit({
        checkInTime: todayAttendance.check_in_time,
        workingMinutes,
      });
      const message = "Day over marked successfully";
      const totalVisits = null;

      await Attendance.updateDayOver([
        workingMinutes,
        unit,
        late,
        hasValue(day_over_odometer_reading) ? String(day_over_odometer_reading).trim() : day_over_odometer_reading,
        day_over_location,
        dayOverPoint.lat,
        dayOverPoint.lng,
        day_over_accuracy || null,
        day_over_device || null,
        todayAttendance.id,
      ]);
      // CHANGED (Dec 2026): the attendance row's own date (was the UTC date, wrong before 5:30 AM IST)
      await generateDailySalaryInternal(employee_id, String(todayAttendance.attendance_date).slice(0, 10));

      // Upload images
      for (const field in req.files) {
        const file = req.files[field][0];

        const upload = await uploadFileToMinio(file, "attendance_photo");

        await Attendance.saveAttendanceImage([
          todayAttendance.id,           // attendance_id
          field,                        // image_type
          process.env.MINIO_BUCKET || "test-crm",                // storage_bucket
          upload.object_path,           // object_path
          upload.file_url,              // file_url
          file.mimetype,                // mime_type
          Math.ceil(file.size / 1024),  // file_size_kb
        ]);
      }

      return res.json({
        message: message,
        working_minutes: workingMinutes,
        visits: todayAttendance.work_type === "field" ? totalVisits : null,
        attendance_unit: unit,
      });
    }

    return res.status(400).json({ message: "Invalid attendance status" });
  } catch (error) {
    console.error("Attendance Error:", error);
    return res.status(500).json({ message: "Server error" });
  }
};

exports.getAttendanceImagesByDate = async (req, res) => {
  try {
    const { employeeId } = req.params;
    const { date } = req.query;

    if (!date) {
      return res.status(400).json({
        message: "Date is required (YYYY-MM-DD)",
      });
    }

    const rows = await Attendance.getAttendanceImagesByDate(employeeId, date);

    if (!rows.length) {
      return res.status(404).json({
        message: "No attendance found for this date",
      });
    }

    const response = {
      employee_id: employeeId,
      attendance_date: date,
      images: {},
    };

    for (const row of rows) {
      if (row.image_type && row.object_path) {
        const presignedUrl = await getPresignedUrl(row.object_path);

        response.images[row.image_type] = presignedUrl;
      }
    }

    return res.json(response);
  } catch (error) {
    console.error("Get Attendance Images Error:", error);
    return res.status(500).json({
      message: "Server error",
    });
  }
};
exports.getMyAttendance = async (req, res) => {
  try {
    const employeeId = req.user?.id; // from token
    let { start_date, end_date, page = 1, limit = 10 } = req.query;

    page = Number(page);
    limit = Number(limit);
    const offset = (page - 1) * limit;

    const attendance = await Attendance.getDayWiseAttendance({
      employeeId, // force from token
      startDate: start_date,
      endDate: end_date,
      limit,
      offset,
    });

    const attendanceWithStatus = attendance.map((row) => ({
      ...row,
      day_status: deriveDayStatus(row),
    }));


    const totalRecords = await Attendance.getDayWiseAttendanceCount({
      employeeId,
      startDate: start_date,
      endDate: end_date,
    });

    return res.json({
      pagination: {
        page,
        limit,
        total_records: totalRecords,
        total_pages: Math.ceil(totalRecords / limit),
      },
      // attendance,
      attendance: attendanceWithStatus,
    });
  } catch (error) {
    console.error("My Attendance Error:", error);
    return res.status(500).json({
      message: "Server error",
    });
  }
};

exports.getDayWiseAttendance = async (req, res) => {
  try {
    let { employee_id, search, start_date, end_date, page = 1, limit = 10, } = req.query;

    page = Number(page);
    limit = Number(limit);
    const offset = (page - 1) * limit;

    const attendance = await Attendance.getDayWiseAttendance({
      employeeId: employee_id,
      search,
      startDate: start_date,
      endDate: end_date,
      limit,
      offset,
    });

    const attendanceWithStatus = attendance.map((row) => ({
      ...row,
      day_status: deriveDayStatus(row),
    }));

    const totalRecords = await Attendance.getDayWiseAttendanceCount({
      employeeId: employee_id,
      search,
      startDate: start_date,
      endDate: end_date,
    });

    return res.json({
      filters: {
        employee_id: employee_id || null,
        search: search || null,
        start_date: start_date || null,
        end_date: end_date || null,
      },
      pagination: {
        page,
        limit,
        total_records: totalRecords,
        total_pages: Math.ceil(totalRecords / limit),
      },
      // attendance,
      attendance: attendanceWithStatus,
    });
  } catch (error) {
    console.error("Day-wise Attendance Error:", error);
    return res.status(500).json({
      message: "Server error",
    });
  }
};

exports.getMonthlyAttendanceSummary = async (req, res) => {
  try {
    const { employeeId } = req.params;
    const { month, year } = req.query;

    if (!month || !year) {
      return res.status(400).json({ message: "Month and year are required" });
    }

    // NEW (Dec 2026): a deactivated employee's month is shown only to Admin / Super Admin
    // (final settlement / reference); everyone else gets 404 as for an unknown employee.
    const [[target]] = await db.query(`SELECT is_active FROM users WHERE id = ?`, [employeeId]);
    if (target && Number(target.is_active) === 0) {
      const access = await getUserAccess(req.user.id);
      if (!access || !access.isAdmin) {
        return res.status(404).json({ message: "This employee is deactivated" });
      }
    }

    const summary = await Attendance.getMonthlyAttendanceSummary(employeeId, month, year);
    const { workingDays, sundays, holidays } = await getWorkingDaysInfo(Number(month), Number(year));
    const presentDays = Number(summary.present_days);

    const avgKmPerFieldDay = summary.travel_tracked_days > 0
      ? (Number(summary.total_km) / Number(summary.travel_tracked_days)).toFixed(1)
      : "0.0";

    // NEW: format avg_login_time ("HH:MM:SS", already IST from the SQL fix)
    // into a friendly 12-hour display, reusing your existing helper
    const avgLoginTimeDisplay = summary.avg_login_time
      ? formatTimeTo12Hour(summary.avg_login_time.slice(0, 5)) // "HH:MM:SS" -> "HH:MM"
      : "—";

    // NEW: format avg_working_minutes into "Xh Ym"
    const avgHours = Math.floor(summary.avg_working_minutes / 60);
    const avgMins = Math.round(summary.avg_working_minutes % 60);
    const avgWorkingHoursDisplay = `${avgHours}h ${avgMins}m`;

    const [[user]] = await db.query(`SELECT name FROM users WHERE id = ?`, [employeeId]);

    return res.json({
      employee_id: employeeId,
      employee_name: user?.name || null,
      month: Number(month),
      year: Number(year),
      summary: {
        working_days: workingDays,
        sundays,
        holidays,
        present_days: presentDays,
        full_days: Number(summary.full_days),
        half_days: Number(summary.half_days),
        holiday_days: Number(summary.holiday_days),
        absent_days: Number(summary.absent_days),
        leave_days: Number(summary.leave_days),
        field_days: Number(summary.field_days),
        tour_days: Number(summary.tour_days),
        office_days: Number(summary.office_days),
        wfh_days: Number(summary.wfh_days),
        total_km: Number(summary.total_km),
        avg_km_per_field_day: avgKmPerFieldDay,
        avg_login_time: avgLoginTimeDisplay,       // NEW — e.g. "9:24 AM"
        avg_working_hours: avgWorkingHoursDisplay, // NEW — e.g. "8h 32m"
      },
    });
  } catch (error) {
    console.error("Monthly Summary Error:", error);
    return res.status(500).json({ message: "Server error" });
  }
};

exports.getDailyAttendanceSummary = async (req, res) => {
  try {
    const { date } = req.query;

    if (!date) {
      return res.status(400).json({
        message: "Date is required",
      });
    }

    const summary = await Attendance.getDailyAttendanceSummary(date);

    return res.json({
      date,
      summary: {
        total_employees: Number(summary.total_employees),
        active_employees: Number(summary.active_employees),
        inactive_employees: Number(summary.inactive_employees),

        //  Updated fields
        checked_in: Number(summary.checked_in),
        completed_day: Number(summary.completed_day),
        half_day: Number(summary.half_day),
        leave_count: Number(summary.leave_count),
        absent_count: Number(summary.absent_count),
        present_total:
          Number(summary.checked_in) + Number(summary.completed_day),
      },
    });
  } catch (error) {
    console.error("Daily Summary Error:", error);
    return res.status(500).json({
      message: "Server error",
    });
  }
};

exports.getMyTeamAttendance = async (req, res) => {
  try {
    const loginUserId = req.user.id;
    const hierarchyIds = await getHierarchyIds(loginUserId);
    const data = await Attendance.getMyTeamAttendance({
      hierarchyIds,
      date: req.query.date,
      level: req.query.level,
      user_id: req.query.user_id
    });

    return res.status(200).json({
      success: true,
      data
    });

  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

exports.getMyTodayAttendance = async (req, res) => {
  try {
    const { employee_id } = req.params; // CHANGED — matches the route's :employee_id

    if (!employee_id) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const attendance = await Attendance.getMyTodayAttendance(employee_id);

    if (!attendance) {
      return res.status(404).json({ success: false, message: "No attendance found for today" });
    }

    const checkIn = attendance.check_in_time ? new Date(attendance.check_in_time) : null;
    const checkOut = attendance.check_out_time ? new Date(attendance.check_out_time) : null;
    const now = new Date();

    const endPoint = checkOut || now;
    const durationMinutes = checkIn
      ? Math.max(0, Math.floor((endPoint - checkIn) / 60000))
      : 0;
    const durationHours = Math.floor(durationMinutes / 60);
    const durationRemMins = durationMinutes % 60;

    const formatIST = (date) =>
      date
        ? date.toLocaleTimeString("en-IN", {
          timeZone: "Asia/Kolkata",
          hour: "numeric",
          minute: "2-digit",
          hour12: true,
        })
        : null;

    return res.json({
      success: true,
      data: {
        status: attendance.status,
        work_type: attendance.work_type,
        field_work_type: attendance.field_work_type,
        visit_location: attendance.visit_location,
        start_time: formatIST(checkIn),
        end_time: formatIST(checkOut),
        duration: `${durationHours}h ${durationRemMins}m`,
        check_in_time_iso: attendance.check_in_time,
        check_out_time_iso: attendance.check_out_time,
        is_active: !checkOut,
      },
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};
const autoClosePreviousDay = async (employeeId) => {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);

  const dateStr = yesterday.toISOString().split("T")[0];

  const attendance = await SalaryDaily.getAttendanceByDate(employeeId, dateStr);

  if (
    attendance &&
    attendance.status === "present" &&
    attendance.check_in_time && //  ADD THIS
    !attendance.check_out_time
  ) {
    await Attendance.updateDayOver([0, "half", 0, null, null, attendance.id]);

    await generateDailySalaryInternal(employeeId, dateStr);
  }
};

exports.getTodayAttendance = async (req, res) => {
  try {
    const { employee_id } = req.params;

    const attendance = await Attendance.getTodayAttendance(employee_id);

    if (!attendance) {
      return res.status(404).json({
        success: false,
        message: "No attendance found for today",
      });
    }

    return res.json({
      success: true,
      data: attendance,
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

exports.adminMarkFullDay = async (req, res) => {
  try {
    const { employee_id, attendance_date, remark } = req.body;

    if (!employee_id || !/^\d{4}-\d{2}-\d{2}$/.test(String(attendance_date || ""))) {
      return res.status(400).json({ message: "employee_id and attendance_date (YYYY-MM-DD) are required" });
    }

    const attendance = await Attendance.getAttendanceByEmployeeDate(employee_id, attendance_date);
    if (!attendance) {
      return res.status(404).json({ message: "No attendance found for this employee on this date" });
    }

    const protectedStates = ["leave", "holiday", "week_off", "WEEK_OFF"];
    if (protectedStates.includes(attendance.status) || protectedStates.includes(attendance.attendance_unit)) {
      return res.status(400).json({ message: "Leave / holiday / week-off days cannot be changed here" });
    }

    if (attendance.status === "day_over" && attendance.attendance_unit === "full") {
      return res.status(400).json({ message: "This day is already marked as Full Day" });
    }

    // generateDailySalaryInternal silently skips locked months, so refuse up front
    const year = Number(attendance_date.slice(0, 4));
    const month = Number(attendance_date.slice(5, 7));
    const [[lockedRow]] = await db.query(
      `SELECT salary_locked FROM emp_salary WHERE employee_id = ? AND month = ? AND year = ?`,
      [employee_id, month, year],
    );
    if (lockedRow && lockedRow.salary_locked === 1) {
      return res.status(400).json({ message: "Salary for this month is locked. Unlock it before changing attendance." });
    }

    await Attendance.adminMarkFullDay({
      attendanceId: attendance.id,
      adminId: req.user.id,
      remark: remark ? String(remark).trim().slice(0, 255) : null,
    });

    // Re-generate that day's salary -> basic = full per-day salary
    await generateDailySalaryInternal(Number(employee_id), attendance_date);

    return res.json({ message: "Day marked as Full Day and salary updated" });
  } catch (error) {
    console.error("Admin Mark Full Day Error:", error);
    return res.status(500).json({ message: "Server error" });
  }
};

module.exports.generateDailySalaryInternal = generateDailySalaryInternal;


// exports.getAttendanceImagesByDate = async (req, res) => {
//   try {
//     const { employeeId } = req.params;
//     const { date } = req.query;

//     if (!date) {
//       return res.status(400).json({
//         message: "Date is required (YYYY-MM-DD)",
//       });
//     }

//     const rows = await Attendance.getAttendanceImagesByDate(employeeId, date);

//     if (!rows.length) {
//       return res.status(404).json({
//         message: "No attendance found for this date",
//       });
//     }

//     // Format response properly
//     const response = {
//       employee_id: employeeId,
//       attendance_date: date,
//       images: {},
//     };

//     rows.forEach((row) => {
//       if (row.image_type && row.file_url) {
//         response.images[row.image_type] = row.file_url;
//       }
//     });

//     return res.json(response);
//   } catch (error) {
//     console.error("Get Attendance Images Error:", error);
//     return res.status(500).json({
//       message: "Server error",
//     });
//   }
// };


// const generateDailySalaryInternal = async (employeeId, date) => {
//   const user = await SalaryDaily.getUserSalaryInfo(employeeId);
//   console.log("USER =>", employeeId, user ? "found" : "NOT FOUND");
//   if (!user) return;

//   const attendance = await SalaryDaily.getAttendanceByDate(employeeId, date);
//   console.log("ATTENDANCE =>", employeeId, date, attendance);
//   if (!attendance) return;

//   const year = new Date(date).getFullYear();
//   const month = new Date(date).getMonth() + 1;

//   // Check if month locked
//   const [[lockedRow]] = await require("../config/db").query(
//     `SELECT salary_locked FROM emp_salary
//      WHERE employee_id = ? AND month = ? AND year = ?`,
//     [employeeId, month, year],
//   );

//   if (lockedRow && lockedRow.salary_locked === 1) return;

//   const daysInMonth = new Date(year, month, 0).getDate();

//   const yearlySalary = Number(user.salary);
//   const monthlySalary = yearlySalary / 12;
//   const perDaySalary = monthlySalary / daysInMonth;

//   let basicSalary = 0;

//   if (attendance.attendance_unit === "full") {
//     basicSalary = perDaySalary;
//   } else if (attendance.attendance_unit === "half") {
//     basicSalary = perDaySalary * 0.5;
//   } else if (["week_off", "absent", "leave"].includes(attendance.attendance_unit)) {
//   basicSalary = 0;
//   // Still continue — don't return early — so a ₹0 row gets saved
// }

//   /* ---------- Working Hours Format ---------- */
//   const totalMinutes = attendance.working_minutes || 0;
//   const hours = Math.floor(totalMinutes / 60);
//   const minutes = totalMinutes % 60;
//   const formattedWorkingHours = `${hours} hr ${minutes} min`;

//   /* ---------- Travel & Daily Allowance ---------- */
//   let travelAllowance = 0;
//   let dailyAllowance = 0;
//   let totalReading = 0;

//   if (attendance.check_out_time && attendance.work_type !== "wfh") {
//     const startKm = Number(attendance.odometer_reading) || 0;
//     const endKm = Number(attendance.day_over_odometer_reading) || 0;

//     let travelledKm = endKm - startKm;

// if (travelledKm < 0) {
//   travelledKm = 0;
// }

// totalReading = travelledKm;

//     // Normalize vehicle type (prevents mismatch bugs)
//     const vehicleType = (attendance.vehicle_type || "").toLowerCase();

//     const rateMap = {
//       two_wheeler: Number(user.two_wheeler_allowance_per_km) || 0,
//       four_wheeler: Number(user.four_wheeler_allowance_per_km) || 0,
//     };

//     const perKmRate = rateMap[vehicleType] || 0;

//     /* ---------- VALIDATION (No silent failure) ---------- */
//     if (travelledKm > 0) {
//       if (!vehicleType) {
//         console.error(
//           ` vehicle_type missing for employee ${employeeId} on ${date}`,
//         );
//       }

//       if (!rateMap.hasOwnProperty(vehicleType)) {
//         console.error(` Invalid vehicle_type: ${attendance.vehicle_type}`);
//       }

//       if (perKmRate === 0) {
//         console.error(` Per KM rate is 0 for vehicle_type: ${vehicleType}`);
//       }
//     }

//     //  Travel Allowance (ALWAYS FULL - as per your requirement)
//     travelAllowance = travelledKm * perKmRate;

//     //  Daily Allowance (ONLY for FULL DAY)
//     if (
//       attendance.attendance_unit === "full" &&
//       travelledKm >= (user.avg_travel_km_per_day || 0)
//     ) {
//       dailyAllowance = Number(user.daily_allowance_with_doc) || 0;
//     } else {
//       dailyAllowance = 0;
//     }

//     /* ---------- Debug Logs ---------- */
//     console.log({
//       employeeId,
//       date,
//       vehicleType,
//       travelledKm,
//       perKmRate,
//       travelAllowance,
//       dailyAllowance,
//     });
//   }

//   /* ---------- Expense Calculation ---------- */

// let hotelExpense = 0;
// let otherExpense = 0;
// let busTrainTollExpense = 0;

// const [expenses] = await db.query(
//   `
//   SELECT
//     expense_type,
//     SUM(amount) as total
//   FROM employee_expense_entries
//   WHERE user_id = ?
//     AND DATE(expense_date) = ?
//     AND status = 'APPROVED'
//   GROUP BY expense_type
//   `,
//   [employeeId, date]
// );

// for (const exp of expenses) {

//   const amount = Number(exp.total) || 0;

//   if (exp.expense_type === "HOTEL") {
//     hotelExpense = amount;
//   }

//   if (exp.expense_type === "OTHER") {
//     otherExpense = amount;
//   }

//   if (exp.expense_type === "BUS_TRAIN_TOLL") {
//     busTrainTollExpense = amount;
//   }
// }

//   /* ---------- Final Salary ---------- */
//   const grossSalary = basicSalary + travelAllowance + dailyAllowance + hotelExpense +
//   otherExpense +
//   busTrainTollExpense;
//   const netSalary = grossSalary;

//   try{
//      await SalaryDaily.saveDailySalary([
//     employeeId,
//     date,
//     attendance.attendance_unit,
//     formattedWorkingHours,
//     perDaySalary.toFixed(2),
//     basicSalary.toFixed(2),
//     travelAllowance.toFixed(2),
//     dailyAllowance.toFixed(2),

//      hotelExpense.toFixed(2),
//   otherExpense.toFixed(2),
//   busTrainTollExpense.toFixed(2),
//   totalReading.toFixed(2),

//     grossSalary.toFixed(2),
//     netSalary.toFixed(2),
//   ]);
//   console.log("SAVED OK =>", employeeId, date);

//   }catch(error){
// // console.error("SAVE FAILED =>", employeeId, date, err.sqlMessage);
// console.error("SAVE FAILED =>", employeeId, date, error.sqlMessage, error.message);
//   }

// };

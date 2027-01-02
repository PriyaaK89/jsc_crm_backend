const { uploadFileToMinio, getPresignedUrl } = require("../utils/fileUpload");
const visitModel = require("../models/visit.model");
const customerModel = require("../models/customer.model");
const db = require("../config/db");
const User = require("../models/user.model");
const { getSubordinates, getHierarchyIds } = require("../controllers/rollingUser.controller");
const { getUsersByLevelAndHierarchy } = require("../models/rollingUser.model");
const whatsappService = require("../services/whatsapp.service");
const attendanceModel = require("../models/empAttendance.model");
const { todayIST } = require("../utils/istDate"); // NEW (Dec 2026)
const beatAttendance = require("./beatAttendance.controller");
const { parsePoint, distanceMeters, isTruthyFlag, visitDuplicateRadius, formatMeters } = require("../utils/geo");
const { acquireNamedLock } = require("../utils/namedLock");
const Permission = require("../models/permission.model");
const partyLocation = require("../models/partyLocation.model"); // NEW (2 Jan 2027, Package 17)

// "2026-11-28 14:05:09" (or a Date) -> "2:05 PM"; used in duplicate-visit messages
// const shortTime = (value) => {
//   const m = String(value || "").match(/(\d{2}):(\d{2})/);
//   if (!m) return "";
//   const h = Number(m[1]);
//   return `${h % 12 === 0 ? 12 : h % 12}:${m[2]} ${h >= 12 ? "PM" : "AM"}`;
// };

// created_at (UTC) -> "4:36 PM" in Indian time
const shortTime = (value) => {
  if (!value) return "";

  // mysql2 gives a Date object; with dateStrings: true it gives "YYYY-MM-DD HH:mm:ss" (UTC)
  const date = value instanceof Date
    ? value
    : new Date(String(value).replace(" ", "T") + "Z");

  if (Number.isNaN(date.getTime())) return "";

  return date
    .toLocaleTimeString("en-US", {
      timeZone: "Asia/Kolkata",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    })
    .replace(/\u202f/g, " "); // newer Node versions put a special space before AM/PM
};

const validPurposes = [
  "new_dist_planning", "sales_order", "sales_return", "collection", "others",
  "product_discussion", "stock_check", "scheme_discussion", "complaint",
  "demand_generation", "farmer_meeting", "recovery_followup",
  "product_demonstration", "competitor_information"
];

const validOutcomes = [
  "successful", "follow_up_required", "order_received", "payment_received",
  "no_requirement", "customer_not_available", "call_again", "escalation_required"
];

const visitPurposeLabels = {
  new_dist_planning: "New Distributor Planning",
  sales_order: "Sales Order",
  sales_return: "Sales Return",
  collection: "Collection",
  others: "Others",
  product_discussion: "Product Discussion",
  stock_check: "Stock Check",
  scheme_discussion: "Scheme Discussion",
  complaint: "Complaint",
  demand_generation: "Demand Generation",
  farmer_meeting: "Farmer Meeting",
  recovery_followup: "Recovery Follow-up",
  product_demonstration: "Product Demonstration",
  competitor_information: "Competitor Information"
};

const visitOutcomeLabels = {
  successful: "Successful",
  follow_up_required: "Follow-up Required",
  order_received: "Order Received",
  payment_received: "Payment Received",
  no_requirement: "No Requirement",
  customer_not_available: "Customer Not Available",
  call_again: "Call Again",
  escalation_required: "Escalation Required"
};

const visitTypeLabels = {
  farmer: "Farmer",
  retailer: "Retailer",
  distributor: "Distributor"
};


// Add near the top of the controller, alongside validPurposes/labels
const isPastVisitCutoff = () => {
  const CUTOFF_HOUR = 19; // 7 PM
  const CUTOFF_MINUTE = 0;

  // Resolve "now" in IST regardless of server's own timezone
  const nowIST = new Date(
    new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" })
  );

  const cutoff = new Date(nowIST);
  cutoff.setHours(CUTOFF_HOUR, CUTOFF_MINUTE, 0, 0);

  return nowIST > cutoff;
};

exports.createVisit = async (req, res) => {
  let releaseVisitLock = null;
  try {
    const {
      visit_type, customer_type, customer_id,
      name, firm_name, firm_address, contact_number, alt_contact_number, gst_number,
      address, area, town, state, district, pincode, father_name,
      visit_purpose, visit_outcome, comment,
      reminder_date, reminder_time, reminder_reason, priority,
      latitude, longitude,
      visit_start_epoch,                              // NEW: visit start time (epoch seconds) from the app
      distributor_ledger_id,                          // used directly for visit_type = distributor,
      // and as the distributor picked for a new retailer
      retailer_id,                                    // existing retailer picked for a new farmer
      new_retailer_name, new_retailer_firm_name,
      new_retailer_contact_number, new_retailer_area,
      new_retailer_district, new_retailer_pincode,
      new_retailer_distributor_ledger_id
    } = req.body;

    // The visit always belongs to the logged-in employee (from the token). A user_id in
    // the request body is never trusted: if it names somebody else the request is refused.
    const user_id = Number(req.user && req.user.id);
    if (!user_id) {
      return res.status(401).json({ success: false, message: "Invalid or expired token" });
    }
    const bodyUserId = req.body.user_id;
    if (bodyUserId !== undefined && bodyUserId !== null && String(bodyUserId).trim() !== "" &&
        Number(bodyUserId) !== user_id) {
      return res.status(403).json({ success: false, message: "You can submit visits only for yourself" });
    }

    console.log("createVisit called | user_id:", user_id, "| body keys:", Object.keys(req.body));

    // ============================================================
    // 1. VALIDATIONS: everything that can fail runs BEFORE any
    //    customer is created, so a failed request leaves no orphans.
    // ============================================================

    // visit_purpose can now be a CSV of multiple reasons (e.g. "sales_order,collection")
    const reasons = String(visit_purpose || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    if (!reasons.length || !reasons.every((r) => validPurposes.includes(r))) {
      return res.status(400).json({ message: "Invalid visit purpose" });
    }

    if (visit_outcome && !validOutcomes.includes(visit_outcome)) {
      return res.status(400).json({ message: "Invalid visit outcome" });
    }

    const attendance = await attendanceModel.getTodayAttendance(user_id);
    if (!attendance) {
      return res.status(400).json({
        success: false,
        message: "Please mark attendance before submitting a visit"
      });
    }

    if (attendance.status === "day_over") {
      return res.status(400).json({
        success: false,
        message: "Attendance already marked as day over. Cannot submit visit."
      });
    }

    // Image is mandatory, so check it early
    const files = req.files || {};
    if (!files.image || !files.image[0]) {
      return res.status(400).json({
        success: false,
        message: "Image is mandatory. Please upload an image."
      });
    }

    // Existing customer must come with an id
    if (customer_type === "existing" && !customer_id) {
      return res.status(400).json({
        message: "Customer ID is required for existing customer"
      });
    }

    // ============================================================
    // 1b. LOCATION: the employee's current GPS position is mandatory, and a location the
    //     phone reports as mocked (fake-GPS app) is refused.
    // ============================================================
    const visitPoint = parsePoint(latitude, longitude);
    if (!visitPoint) {
      return res.status(400).json({
        success: false,
        message: "Your current location could not be captured. Please turn on GPS, allow location access and try again. A visit cannot be submitted without your location.",
        data: { code: "LOCATION_REQUIRED" },
      });
    }
    if (isTruthyFlag(req.body.is_mock_location)) {
      return res.status(400).json({
        success: false,
        message: "Your phone is using a mock (fake) location. Turn off any fake-GPS app or mock location setting and try again.",
        data: { code: "MOCK_LOCATION" },
      });
    }

    // Visit start time and duration.
    // The client sends only the start epoch (seconds); the duration is
    // computed from the SERVER clock so the device clock can't fake it.
    let startEpoch = Number(clean(visit_start_epoch));
    let durationSeconds = null;
    const nowSec = Math.floor(Date.now() / 1000);

    if (
      Number.isFinite(startEpoch) &&
      startEpoch > 0 &&
      startEpoch <= nowSec + 60 &&      // not in the future (60s clock skew allowed)
      nowSec - startEpoch < 86400       // not older than 24 hours
    ) {
      durationSeconds = Math.max(0, nowSec - startEpoch);
    } else {
      startEpoch = null;
      durationSeconds = null;
    }

    // ============================================================
    // 1c. DUPLICATE VISITS - checked BEFORE any customer / retailer is created.
    //     One lock per employee, so two submissions sent at the same moment are checked
    //     one after the other and cannot both pass.
    // ============================================================
    try {
      releaseVisitLock = await acquireNamedLock(`crm_visit_submit_${user_id}`, 15);
    } catch (lockErr) {
      if (lockErr.code === "LOCK_BUSY") {
        return res.status(429).json({ success: false, message: lockErr.message, data: { code: "VISIT_SUBMIT_BUSY" } });
      }
      throw lockErr;
    }

    // a) the same customer (or distributor) already visited by this employee today
    let sameCustomerVisit = null;
    if (visit_type === "distributor" && distributor_ledger_id) {
      sameCustomerVisit = await visitModel.findTodayVisitForDistributorLedger(user_id, distributor_ledger_id);
    } else if (customer_type === "existing" && customer_id) {
      sameCustomerVisit = await visitModel.findTodayVisitForCustomer(user_id, customer_id);
    }
    if (sameCustomerVisit) {
      const who = sameCustomerVisit.party_name || "this customer";
      return res.status(409).json({
        success: false,
        message: `You have already submitted a visit for ${who} today${sameCustomerVisit.created_at ? ` at ${shortTime(sameCustomerVisit.created_at)}` : ""}. Only one visit per customer per day is allowed.`,
        data: { code: "DUPLICATE_CUSTOMER_VISIT", visit_id: sameCustomerVisit.id },
      });
    }

    // b) another visit of this employee today from the same place (within the radius),
    //    whatever customer it was for
    const radius = visitDuplicateRadius();
    const todayPoints = await visitModel.getTodayVisitPointsOfUser(user_id);
    let nearest = null;
    for (const v of todayPoints) {
      const p = parsePoint(v.latitude, v.longitude);
      if (!p) continue;
      const d = distanceMeters(visitPoint, p);
      if (d <= radius && (!nearest || d < nearest.distance)) nearest = { ...v, distance: d };
    }
    if (nearest) {
      const who = nearest.party_name || "another customer";
      return res.status(409).json({
        success: false,
        message: `Visit rejected: you already submitted a visit from this location today (${who}${nearest.created_at ? ` at ${shortTime(nearest.created_at)}` : ""}, ${formatMeters(nearest.distance)} m away). A new visit must be at least ${radius} m away from your other visits of the day, even for a different customer.`,
        data: {
          code: "DUPLICATE_LOCATION_VISIT",
          visit_id: nearest.id,
          distance_meters: Math.round(nearest.distance * 10) / 10,
          radius_meters: radius,
        },
      });
    }

    let finalCustomerId = customer_id;

    // ============================================================
    // 2. DISTRIBUTOR VISIT: always resolves to the one customers row
    //    that represents this employee's assigned ledger. Never goes
    //    through the new/existing customer_type flow at all.
    // ============================================================
    if (visit_type === "distributor") {
      if (!distributor_ledger_id) {
        return res.status(400).json({ message: "Please select a distributor" });
      }
      finalCustomerId = await customerModel.findOrCreateDistributorCustomer(
        distributor_ledger_id,
        user_id
      );
    }

    // ============================================================
    // 2b. BEAT CHECK: an existing party (or distributor) must be in the
    //     beat chosen at today's attendance. New customers, manual
    //     working area, ADHOC beats and beats without parties are not
    //     restricted.
    // ============================================================
    const isExistingParty = visit_type === "distributor" || customer_type !== "new";
    if (isExistingParty && finalCustomerId) {
      const visitorId = Number((req.user && req.user.id) || user_id);
      const beatCheck = await beatAttendance.checkVisitParty(visitorId, Number(finalCustomerId));
      if (!beatCheck.allowed) {
        return res.status(403).json({
          success: false,
          message: beatAttendance.PARTY_NOT_IN_BEAT_MSG,
          data: {
            code: "PARTY_NOT_IN_BEAT",
            beat_id: beatCheck.beat_id,
            beat_name: beatCheck.beat_name,
            customer_id: Number(finalCustomerId),
          },
        });
      }
    }

    // ============================================================
    // 2c. NEW (Package 17) PARTY LOCATION: an existing party whose location was saved by an
    //     earlier visit can be visited only from within partyLocationRadius() metres (10 m) of
    //     it. Nothing is checked for a new customer, for a party without a saved location, or
    //     while sql/PL1 is not run.
    // ============================================================
    if (isExistingParty && finalCustomerId) {
      const saved = await partyLocation.getByCustomer(finalCustomerId);
      const savedPoint = saved ? parsePoint(saved.latitude, saved.longitude) : null;
      if (savedPoint) {
        const partyRadius = partyLocation.partyLocationRadius();
        const distance = distanceMeters(visitPoint, savedPoint);
        if (distance > partyRadius) {
          return res.status(409).json({
            success: false,
            message: `Visit rejected: you are ${formatMeters(distance)} m away from this party's saved location. A visit can be submitted only within ${partyRadius} m of the party's location. Go to the party's shop / place, capture your location again and submit.`,
            data: {
              code: "PARTY_LOCATION_MISMATCH",
              customer_id: Number(finalCustomerId),
              distance_meters: Math.round(distance * 10) / 10,
              radius_meters: partyRadius,
              party_latitude: savedPoint.lat,
              party_longitude: savedPoint.lng,
            },
          });
        }
      }
    }

    // ============================================================
    // 3. NEW CUSTOMER FLOW: retailer or farmer
    // ============================================================
    if (customer_type === "new" && (visit_type === "retailer" || visit_type === "farmer")) {
      if (!name) {
        return res.status(400).json({ message: "Customer name required" });
      }

      const existing = await customerModel.findCustomer(contact_number, visit_type);
      if (existing) {
        return res.status(400).json({ message: "Customer already exists with this mobile number" });
      }

      let resolvedRetailerId = clean(retailer_id);
      let resolvedDistributorLedgerId = clean(distributor_ledger_id);

      if (visit_type === "retailer" && !resolvedDistributorLedgerId) {
        return res.status(400).json({ message: "Please assign a distributor for this retailer" });
      }

      // Farmer visit, creating a brand-new retailer inline
      if (visit_type === "farmer" && !resolvedRetailerId && new_retailer_name) {
        if (!new_retailer_distributor_ledger_id) {
          return res.status(400).json({ message: "Please assign a distributor for the new retailer" });
        }

        resolvedRetailerId = await customerModel.createCustomer([
          "retailer", new_retailer_name, clean(new_retailer_firm_name), null,
          new_retailer_contact_number, null, null,
          clean(new_retailer_area) || "", clean(new_retailer_area) || "",
          null, null,
          clean(new_retailer_district) || "", clean(new_retailer_pincode) || "",
          null, new_retailer_distributor_ledger_id, user_id
        ]);
        resolvedDistributorLedgerId = new_retailer_distributor_ledger_id;
      }

      if (visit_type === "farmer") {
        if (!resolvedRetailerId) {
          return res.status(400).json({ message: "Please assign a retailer for this farmer" });
        }
        if (!resolvedDistributorLedgerId) {
          return res.status(400).json({ message: "Please assign a distributor for this farmer" });
        }
        const retailer = await customerModel.getCustomerById(resolvedRetailerId);
        if (!retailer || retailer.type !== "retailer") {
          return res.status(400).json({ message: "Selected retailer is invalid" });
        }
      }
      const isFarmerVisit = visit_type === "farmer";

      finalCustomerId = await customerModel.createCustomer([
        visit_type, name, firm_name, firm_address, contact_number,
        clean(alt_contact_number), clean(gst_number),
        address, area, clean(town), clean(state), district, pincode,
        visit_type === "farmer" ? resolvedRetailerId : null,
        resolvedDistributorLedgerId,
        user_id,
        isFarmerVisit ? clean(father_name) : null
      ]);

      // ---- many-to-many links (idempotent) ----
      if (visit_type === "retailer") {
        await customerModel.linkRetailerToDistributor(finalCustomerId, resolvedDistributorLedgerId, user_id);
      }
      if (visit_type === "farmer") {
        // Retailer picked (or created) under this distributor -> make sure the
        // retailer<->distributor link exists. This is the "forgotten retailer" case.
        await customerModel.linkRetailerToDistributor(resolvedRetailerId, resolvedDistributorLedgerId, user_id);
        await customerModel.linkFarmerToRetailer(finalCustomerId, resolvedRetailerId, user_id);
      }
    }

    // ============================================================
    // 4. UPLOAD IMAGES
    // ============================================================
    const cleanedReminderDate = clean(reminder_date);
    const cleanedReminderTime = clean(reminder_time);

    const mainUpload = await uploadFileToMinio(files.image[0], "visits");
    const imagePath = mainUpload.object_path;

    let shopImagePath = null;
    if (files.shop_image && files.shop_image[0]) {
      const shopUpload = await uploadFileToMinio(files.shop_image[0], "visits_shop");
      shopImagePath = shopUpload.object_path;
    }

    let documentImagePath = null;
    if (files.document_image && files.document_image[0]) {
      const docUpload = await uploadFileToMinio(files.document_image[0], "visits_documents");
      documentImagePath = docUpload.object_path;
    }

    // ============================================================
    // 5. SAVE THE VISIT (18 values, matching the INSERT in visit.model.js)
    // ============================================================
    const visitId = await visitModel.createVisit([
      user_id,
      finalCustomerId,
      visit_type,
      customer_type === "existing" ? "old" : customer_type,
      visit_purpose,                                   // stored as CSV
      clean(visit_outcome),
      comment,
      cleanedReminderDate,
      cleanedReminderTime,
      clean(reminder_reason),
      clean(priority) ? String(clean(priority)).toLowerCase() : null,
      imagePath,
      shopImagePath,
      documentImagePath,
      visitPoint.lat,
      visitPoint.lng,
      startEpoch,                                      // -> FROM_UNIXTIME(?) = visit_start_time
      durationSeconds                                  // -> visit_duration_seconds
    ]);

    // NEW (Package 17): save / update the party's GPS location in party_gps_locations (the visit
    // itself is already saved and stays as it is; a failure here only logs)
    try {
      await partyLocation.recordVisit({
        customerId: finalCustomerId,
        partyType: visit_type,
        distributorLedgerId: visit_type === "distributor" ? distributor_ledger_id : null,
        lat: visitPoint.lat,
        lng: visitPoint.lng,
        visitId,
        userId: user_id,
      });
    } catch (locErr) {
      console.error("party location save failed (visit " + visitId + "):", locErr.message);
    }

    // the visit row exists now: a parallel submission will see it, so the lock can go
    // before the (slow) WhatsApp message below
    if (releaseVisitLock) await releaseVisitLock();

    // ============================================================
    // 6. LABELS + WHATSAPP
    // ============================================================
    const joinPurposeLabels = (csv) =>
      String(csv || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((r) => visitPurposeLabels[r] || r)
        .join(", ");

    const resolvedVisitType = visitTypeLabels[visit_type] || visit_type;
    const resolvedVisitPurpose = joinPurposeLabels(visit_purpose);
    const resolvedVisitOutcome = visit_outcome
      ? (visitOutcomeLabels[visit_outcome] || visit_outcome)
      : null;

    try {
      const visit = await visitModel.getVisitWhatsappData(visitId);

      if (visit && visit.contact_number && visit.customer_name && visit.employee_name) {
        let mobile = visit.contact_number.replace(/\D/g, "");
        if (!mobile.startsWith("91")) {
          mobile = "91" + mobile;
        }

        await whatsappService.sendTemplateMessage(
          mobile,
          "visit_submitted",
          "en_US",
          [
            {
              type: "body",
              parameters: [
                { type: "text", text: visit.customer_name },
                { type: "text", text: visit.employee_name },
                { type: "text", text: visitTypeLabels[visit.visit_type] || visit.visit_type },
                { type: "text", text: joinPurposeLabels(visit.visit_purpose) },
                { type: "text", text: visit.visit_date }
              ]
            }
          ]
        );
      }
    } catch (err) {
      console.error("WhatsApp Error:", err.response?.data || err.message);
    }

    // ============================================================
    // 7. RESPONSE
    // ============================================================
    return res.status(201).json({
      success: true,
      message: "Visit created successfully",
      data: {
        visitId,
        visit_type: visit_type,
        visit_type_label: resolvedVisitType,
        visit_purpose: visit_purpose,
        visit_purpose_label: resolvedVisitPurpose,
        visit_outcome: visit_outcome || null,
        visit_outcome_label: resolvedVisitOutcome,
        visit_duration_seconds: durationSeconds
      }
    });

  } catch (err) {
    console.error(" ERROR:", err);
    return res.status(500).json({
      message: err.message,
      error: err
    });
  } finally {
    if (releaseVisitLock) await releaseVisitLock();
  }
};

const clean = (value) => {
  if (!value) return null;
  if (value === "null" || value === "undefined") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  return value;
};

// null = no restriction, otherwise the user ids this person may see
const getVisibleUserIds = async (user) => {
  if (["ADMIN", "SUPER_ADMIN"].includes(user.role)) return null;

  const access = await Permission.getUserAccess(user.id);
  if (access && access.isActive && (access.isAdmin || access.codes.has("VERIFY_VISIT"))) {
    return null;
  }

  const team = await User.getSubordinateIds(user.id);
  return [...new Set([user.id, ...(team || [])].map(Number))];
};

exports.getVisits = async (req, res) => {
  try {
    const filters = {
      user_id: clean(req.query.user_id),
      visit_type: clean(req.query.visit_type),
      district: clean(req.query.district),
      from_date: clean(req.query.from_date),
      to_date: clean(req.query.to_date),
      verification_status: clean(req.query.verification_status),
      search: clean(req.query.search),
      page: req.query.page || 1,
      limit: req.query.limit || 10,
    };

    // null = no restriction (Admin / Super Admin / VERIFY_VISIT), otherwise own + team
    const userIds = await getVisibleUserIds(req.user);

    const result = await visitModel.getVisits({ ...filters, user_ids: userIds });

    const data = await Promise.all(
      result.data.map(async (item) => ({
        ...item,
        image_url: item.image_path ? await getPresignedUrl(item.image_path) : null,
      }))
    );

    return res.status(200).json({
      success: true,
      total: result.total,
      page: result.page,
      limit: result.limit,
      totalPages: result.totalPages,
      data,
    });
  } catch (err) {
    console.error("getVisits Error:", err);
    return res.status(500).json({ error: err.message });
  }
};

// exports.getVisits = async (req, res) => {
//   try {
//     const loggedInUser = req.user;
//     const filters = {
//       user_id: clean(req.query.user_id),
//       visit_type: clean(req.query.visit_type),
//       district: clean(req.query.district),
//       from_date: clean(req.query.from_date),
//       to_date: clean(req.query.to_date),
//       search: clean(req.query.search),
//       page: req.query.page || 1,
//       limit: req.query.limit || 10,
//     };

//     // let userIds = null; //  default = no restriction
//         const userIds = await getVisibleUserIds(loggedInUser);

//     //  Only apply hierarchy for NON-admin users
//     if (!["ADMIN", "SUPER_ADMIN"].includes(loggedInUser.role)) {
//       // userIds = await User.getSubordinateIds(loggedInUser.id);
//           const userIds = await getVisibleUserIds(loggedInUser);
//     }

//     const result = await visitModel.getVisits({ ...filters, user_ids: userIds });

//     const data = await Promise.all(
//       result.data.map(async (item) => ({
//         ...item, image_url: item.image_path ? await getPresignedUrl(item.image_path) : null
//       }))
//     );

//     res.status(200).json({
//       success: true, total: result.total, page: result.page,
//       limit: result.limit, totalPages: result.totalPages,
//       data
//     });

//   } catch (err) {
//     res.status(500).json({ error: err.message });
//   }
// };

exports.getMyVisits = async (req, res) => {
  try {
    const userId = req.user.id;
    const period = clean(req.query.period); // today | week | month | all

    let from_date = clean(req.query.from_date);
    let to_date = clean(req.query.to_date);

    if (period && period !== "all") {
      const nowIST = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
      const pad = (n) => String(n).padStart(2, "0");
      const toISO = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

      if (period === "today") {
        from_date = to_date = toISO(nowIST);
      } else if (period === "week") {
        const day = nowIST.getDay();
        const diffToMonday = day === 0 ? 6 : day - 1;
        const monday = new Date(nowIST);
        monday.setDate(nowIST.getDate() - diffToMonday);
        from_date = toISO(monday);
        to_date = toISO(nowIST);
      } else if (period === "month") {
        const first = new Date(nowIST.getFullYear(), nowIST.getMonth(), 1);
        from_date = toISO(first);
        to_date = toISO(nowIST);
      }
    }

    const filters = {
      user_ids: [userId],
      visit_type: clean(req.query.visit_type),
      district: clean(req.query.district),
      from_date,
      to_date,
      search: clean(req.query.search),
      page: req.query.page || 1,
      limit: req.query.limit || 10
    };

    const result = await visitModel.getVisits(filters);
    const data = await Promise.all(
      result.data.map(async (item) => ({
        ...item,
        image_url: item.image_path ? await getPresignedUrl(item.image_path) : null
      }))
    );

    return res.status(200).json({
      success: true, total: result.total, page: result.page,
      limit: result.limit, totalPages: result.totalPages, data
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};

// without date filters
// exports.getMyVisits = async (req, res) => {
//   try {
//     const userId = req.user.id;

//     const filters = {
//       user_ids: [userId], // FIXED
//       visit_type: clean(req.query.visit_type),
//       district: clean(req.query.district),
//       from_date: clean(req.query.from_date),
//       to_date: clean(req.query.to_date),
//       search: clean(req.query.search),
//       page: req.query.page || 1,
//       limit: req.query.limit || 10
//     };

//     const result = await visitModel.getVisits(filters);

//     const data = await Promise.all(
//       result.data.map(async (item) => ({
//         ...item,
//         image_url: item.image_path
//           ? await getPresignedUrl(item.image_path)
//           : null
//       }))
//     );

//     return res.status(200).json({
//       success: true,
//       total: result.total,
//       page: result.page,
//       limit: result.limit,
//       totalPages: result.totalPages,
//       data
//     });

//   } catch (err) {
//     return res.status(500).json({ error: err.message });
//   }
// };



exports.getTodayVisit = async (req, res) => {
  try {
    // const today = new Date().toISOString().split("T")[0];
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

    const result = await visitModel.getVisits({
      user_ids: [req.user.id],
      from_date: today,
      to_date: today,
      page: 1,
      limit: 50
    });

    res.json({ success: true, data: result.data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.getTodayVisitCount = async (req, res) => {
  try {
    const userId = req.user.id;
    const [rows] = await db.query(
      `SELECT COUNT(*) as total 
       FROM visits 
       WHERE user_id = ? 
       AND DATE(created_at) = CURDATE()
       AND verification_status <> 'NOT_VERIFIED'`,
      [userId]
    );
    // NEW (Dec 2026): the APK shows "Visit Reminder" notifications only while today's attendance
    // (Indian date) is Present - Field Work and Day Over is not done yet. The server decides.
    const [attRows] = await db.query(
      `SELECT id FROM emp_attendance
       WHERE employee_id = ? AND attendance_date = ?
         AND status = 'present' AND work_type = 'field'
       LIMIT 1`,
      [userId, todayIST()]
    );
    return res.json({
      success: true,
      totalVisits: rows[0].total,
      visit_reminder_allowed: attRows.length > 0,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.getVisitReport = async (req, res) => {
  try {
    const filters = {
      user_id: clean(req.query.user_id),
      from_date: clean(req.query.from_date),
      to_date: clean(req.query.to_date),
      visit_type: clean(req.query.visit_type),

      // NEW
      search: clean(req.query.search),
      page: clean(req.query.page),
      limit: clean(req.query.limit),
    };

    const result = await visitModel.getVisitReportSummary(filters);

    res.status(200).json({
      success: true,
      total: result.total,
      page: result.page,
      limit: result.limit,
      totalPages: result.totalPages,
      count: result.data.length,
      data: result.data,
    });

  } catch (err) {
    console.log("getVisitReport Error:", err);
    res.status(500).json({
      success: false,
      error: err.message,
    });
  }
};

exports.getUsersBySelectedLevel = async (req, res) => {
  try {
    const loginUserId = req.user.id;
    const selectedLevel = Number(req.query.level);

    if (!selectedLevel) {
      return res.status(400).json({
        success: false,
        message: "level is required"
      });
    }

    const hierarchyUsers = await getSubordinates(loginUserId);
    const users = hierarchyUsers.filter(user => Number(user.level) === selectedLevel);
    return res.status(200).json({ success: true, data: users });

  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

exports.getHierarchyVisits = async (req, res) => {
  try {
    const loginUserId = req.user.id;

    const hierarchyIds = await getHierarchyIds(loginUserId);

    const data = await visitModel.getHierarchyVisitSummary({
      user_ids: hierarchyIds,
      from_date: req.query.start_date,
      to_date: req.query.end_date,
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

exports.getUserVisitDetails = async (req, res) => {
  try {
    const userId = req.params.userId;
    const { start_date, end_date } = req.query;

    const visits = await visitModel.getUserVisitDetails(userId, start_date, end_date);
    const data = await Promise.all(
      visits.map(async (visit) => ({
        ...visit,
        image_url: visit.image_path
          ? await getPresignedUrl(visit.image_path)
          : null
      }))
    );
    return res.status(200).json({
      success: true,
      total_visits: visits.length,
      data
    });

  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

exports.getMyVisitSummary = async (req, res) => {
  try {
    const userId = req.user.id;
    const nowIST = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
    const year = Number(clean(req.query.year)) || nowIST.getFullYear();
    const month = Number(clean(req.query.month)) || (nowIST.getMonth() + 1);

    const summary = await visitModel.getMonthlySummary(userId, year, month);

    const isCurrentMonth = year === nowIST.getFullYear() && month === nowIST.getMonth() + 1;
    const daysElapsed = isCurrentMonth ? nowIST.getDate() : new Date(year, month, 0).getDate();
    const totalVisits = Number(summary.total_visits) || 0;

    return res.status(200).json({
      success: true,
      year, month,
      data: {
        total_visits: totalVisits,
        successful: Number(summary.successful) || 0,
        follow_ups: Number(summary.follow_ups) || 0,
        orders_from_visits: Number(summary.orders_from_visits) || 0,
        new_customers: Number(summary.new_customers) || 0,
        avg_visits_per_day: daysElapsed ? Number((totalVisits / daysElapsed).toFixed(1)) : 0
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.getMyVisitDetailsById = async (req, res) => {
  try {
    const visitId = req.params.id;

    // fetch the visit first, access is checked below
    const visit = await visitModel.getVisitByIdAdmin(visitId);

    if (!visit) {
      return res.status(404).json({ success: false, message: "Visit not found" });
    }

    // Own visit, team's visit, or any visit for Admin / Super Admin / VERIFY_VISIT
    const isOwnVisit = Number(visit.user_id) === Number(req.user.id);

    if (!isOwnVisit) {
      const allowedUserIds = await getVisibleUserIds(req.user); // null = no restriction

      if (allowedUserIds && !allowedUserIds.includes(Number(visit.user_id))) {
        return res.status(404).json({ success: false, message: "Visit not found" });
      }
    }

    const data = {
      ...visit,
      image_url: visit.image_path ? await getPresignedUrl(visit.image_path) : null,
      shop_image_url: visit.shop_image_path ? await getPresignedUrl(visit.shop_image_path) : null,
      document_image_url: visit.document_image_path ? await getPresignedUrl(visit.document_image_path) : null
    };

    return res.status(200).json({ success: true, data });
  } catch (err) {
    console.error("getMyVisitDetailsById Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// exports.getMyVisitDetailsById = async (req, res) => {
//   try {
//     const visitId = req.params.id;
//     const isAdmin = ["ADMIN", "SUPER_ADMIN"].includes(req.user.role);

//      const visit = isAdmin
//       ? await visitModel.getVisitByIdAdmin(visitId)
//       : await visitModel.getVisitByIdForUser(visitId, req.user.id);

//     if (!visit) {
//       return res.status(404).json({ success: false, message: "Visit not found" });
//     }

//     // Non-admins can open their own visits and their team's visits
//     if (!isAdmin) {
//       const allowedUserIds = await User.getSubordinateIds(req.user.id);

//       if (!allowedUserIds.includes(Number(visit.user_id))) {
//         return res.status(404).json({ success: false, message: "Visit not found" });
//       }
//     }

//     const data = {
//       ...visit,
//       image_url: visit.image_path ? await getPresignedUrl(visit.image_path) : null,
//       shop_image_url: visit.shop_image_path ? await getPresignedUrl(visit.shop_image_path) : null,
//       document_image_url: visit.document_image_path ? await getPresignedUrl(visit.document_image_path) : null
//     };

//     return res.status(200).json({ success: true, data });
//   } catch (err) {
//     return res.status(500).json({ success: false, message: err.message });
//   }
// };


exports.getFollowUpVisits = async (req, res) => {
  try {
    const validStatuses = ["overdue", "due_today", "upcoming", "no_date", "completed"];
    const status = clean(req.query.status);

    if (status && !validStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status. Use one of: ${validStatuses.join(", ")}`
      });
    }

    // Admins see everyone. Others see their own and their team's follow-ups.
    let userIds = null;
    if (!["ADMIN", "SUPER_ADMIN"].includes(req.user.role)) {
      const subordinateIds = await User.getSubordinateIds(req.user.id);
      userIds = [...new Set([req.user.id, ...(subordinateIds || [])])];
    }

    // "en-CA" formats the date as YYYY-MM-DD
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    

    const result = await visitModel.getFollowUpVisits({
      today,
      status,
      user_ids: userIds,
      user_id: clean(req.query.user_id),
      visit_type: clean(req.query.visit_type),
      priority: clean(req.query.priority),
      district: clean(req.query.district),
      from_date: clean(req.query.from_date),
      to_date: clean(req.query.to_date),
      search: clean(req.query.search),
      page: req.query.page || 1,
      limit: req.query.limit || 10
    });

    const data = await Promise.all(
      result.data.map(async (item) => ({
        ...item,
        image_url: item.image_path ? await getPresignedUrl(item.image_path) : null
      }))
    );

    return res.status(200).json({
      success: true,
      total: result.total,
      page: result.page,
      limit: result.limit,
      totalPages: result.totalPages,
      summary: result.summary,
      data
    });
  } catch (err) {
    console.error("getFollowUpVisits Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// exports.getHierarchyVisits = async (req, res) => {
//   try {
//     const loginUserId = req.user.id;

//     const hierarchyIds = await getHierarchyIds(loginUserId);

//     const data = await visitModel.getHierarchyVisitSummary({
//       user_ids: hierarchyIds,
//       date: req.query.date,
//       level: req.query.level,
//       user_id: req.query.user_id
//     });

//     return res.status(200).json({
//       success: true,
//       data
//     });

//   } catch (error) {
//     return res.status(500).json({
//       success: false,
//       message: error.message
//     });
//   }
// };

// exports.getUserVisitDetails = async (req, res) => {
//   try {
//     const userId = req.params.userId;
//     const date = req.query.date;

//     const visits = await visitModel.getUserVisitDetails(userId, date);
//     const data = await Promise.all(
//       visits.map(async (visit) => ({
//         ...visit,
//         image_url: visit.image_path
//           ? await getPresignedUrl(visit.image_path)
//           : null
//       }))
//     );
//     return res.status(200).json({
//       success: true,
//       total_visits: visits.length,
//       data
//     });

//   } catch (error) {
//     return res.status(500).json({
//       success: false,
//       message: error.message
//     });
//   }
// };
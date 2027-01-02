// models/partyLocation.model.js — NEW (2 Jan 2027, Package 17)
// The saved GPS location of a party (retailer / farmer / distributor = one customers row), in its
// own table party_gps_locations (sql/PL1), so the visits table and its data are not touched.
//
//   * the FIRST visit submitted for a party saves the party location (latitude / longitude)
//   * every later visit must be within partyLocationRadius() metres of it (checked by
//     visit.controller before anything is saved); an accepted visit updates last_* only
//   * until sql/PL1 is run nothing is saved or checked (tableExists() = false)
const db = require("../config/db");

const TABLE = "party_gps_locations";
const CACHE_MS = 5 * 60 * 1000; // a missing table is looked for again after 5 minutes
let cache = { at: 0, exists: false };

const tableExists = async () => {
  if (cache.exists || Date.now() - cache.at < CACHE_MS) return cache.exists && true;
  try {
    const [rows] = await db.query(
      `SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1`,
      [TABLE],
    );
    cache = { at: Date.now(), exists: rows.length > 0 };
  } catch (e) {
    cache = { at: Date.now(), exists: false };
  }
  return cache.exists;
};

// Allowed distance (metres) between the employee and the saved party location.
// PARTY_LOCATION_RADIUS_METERS in .env changes it without a code change; default 10.
const partyLocationRadius = () => {
  const n = Number(process.env.PARTY_LOCATION_RADIUS_METERS);
  return Number.isFinite(n) && n > 0 && n <= 5000 ? n : 10;
};

const num = (v) => (v === null || v === undefined ? null : Number(v));

/** the saved location of a party, or null (also null while sql/PL1 is not run) */
const getByCustomer = async (customerId) => {
  const id = Number(customerId);
  if (!Number.isInteger(id) || id <= 0 || !(await tableExists())) return null;
  const [rows] = await db.query(
    `SELECT customer_id, party_type, latitude, longitude, set_at, source_visit_id,
            last_latitude, last_longitude, last_visit_at, visit_count
       FROM ${TABLE} WHERE customer_id = ? LIMIT 1`,
    [id],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    ...r,
    latitude: num(r.latitude),
    longitude: num(r.longitude),
    last_latitude: num(r.last_latitude),
    last_longitude: num(r.last_longitude),
  };
};

/**
 * After a visit is saved: the first visit of a party saves its location; a later one updates
 * last_* (the saved location never moves by itself). Returns true when something was written.
 */
const recordVisit = async ({ customerId, partyType, distributorLedgerId = null, lat, lng, visitId, userId }) => {
  const id = Number(customerId);
  if (!Number.isInteger(id) || id <= 0 || !(await tableExists())) return false;
  await db.query(
    `INSERT INTO ${TABLE}
       (customer_id, party_type, distributor_ledger_id, latitude, longitude, source_visit_id, set_by, set_at,
        last_latitude, last_longitude, last_visit_id, last_visit_by, last_visit_at, visit_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, NOW(), ?, ?, ?, ?, NOW(), 1)
     ON DUPLICATE KEY UPDATE
       last_latitude = VALUES(last_latitude),
       last_longitude = VALUES(last_longitude),
       last_visit_id = VALUES(last_visit_id),
       last_visit_by = VALUES(last_visit_by),
       last_visit_at = NOW(),
       visit_count = visit_count + 1`,
    [id, String(partyType || ""), distributorLedgerId ? Number(distributorLedgerId) : null,
      lat, lng, visitId || null, userId || null, lat, lng, visitId || null, userId || null],
  );
  return true;
};

module.exports = { TABLE, tableExists, partyLocationRadius, getByCustomer, recordVisit };

// GPS helpers shared by attendance, visits and distributor onboarding.
// Every location rule is decided here, on the server, from the values in the request,
// so the rules hold whatever app or tool sends the request.

const EARTH_RADIUS_M = 6371000;

// "12.34" / 12.34 -> 12.34; "", null, "null", "abc" -> null
const toNumberOrNull = (value) => {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s || s === "null" || s === "undefined") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

// A usable GPS point: both numbers present, inside the valid ranges, and not 0,0
// (what a phone reports when it has no fix).
const parsePoint = (lat, lng) => {
  const la = toNumberOrNull(lat);
  const ln = toNumberOrNull(lng);
  if (la === null || ln === null) return null;
  if (la < -90 || la > 90 || ln < -180 || ln > 180) return null;
  if (la === 0 && ln === 0) return null;
  return { lat: la, lng: ln };
};

// Great-circle distance in metres (haversine)
const distanceMeters = (a, b) => {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
};

// The device said the location came from a mock / fake-GPS provider.
// Accepts true / 1 / "1" / "true" / "yes" (multipart fields arrive as strings).
const isTruthyFlag = (value) => {
  if (value === true || value === 1) return true;
  const s = String(value === undefined || value === null ? "" : value).trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes";
};

// Radius for "another visit from the same place" (metres). VISIT_DUPLICATE_RADIUS_METERS
// in .env changes it without a code change; anything invalid falls back to 10.
const visitDuplicateRadius = () => {
  const n = Number(process.env.VISIT_DUPLICATE_RADIUS_METERS);
  return Number.isFinite(n) && n > 0 && n <= 1000 ? n : 10;
};

const formatMeters = (m) => (m < 10 ? m.toFixed(1) : String(Math.round(m)));

module.exports = {
  toNumberOrNull,
  parsePoint,
  distanceMeters,
  isTruthyFlag,
  visitDuplicateRadius,
  formatMeters,
};

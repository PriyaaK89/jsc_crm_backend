// services/bellPush.js — NEW (Dec 2026)
// Sends every new in-app (bell) notification to the user's phones as a push, so it shows in the
// Android notification bar while the APK is in the background or closed.
// The 17 places that write beat_notifications are NOT changed: this job reads new rows
// (id > last pushed id) every 15 seconds and pushes them with the existing Firebase setup
// (config/firebase.js, the phone tokens in chat_device_tokens registered by the APK at login).
//  - notification_push_state (sql/EN1) remembers the last pushed id: a restart never re-sends
//  - MySQL GET_LOCK: when the backend runs as several processes, only one of them sends
//  - at most once: the id is saved before sending; rows older than 6 hours are not pushed
//  - without EN1 or without Firebase settings nothing happens (logged once)
const db = require("../config/db");

const LOCK = "jsc_bell_push";
const BATCH = 200;
const MAX_AGE_HOURS = 6;
const CHANNEL = "crm_alerts_v1"; // must match the APK (fcm_service.dart)
const BAD_TOKEN_CODES = ["messaging/registration-token-not-registered", "messaging/invalid-registration-token"];

let warned = false;
const warnOnce = (msg) => {
  if (!warned) console.warn(`[bell-push] ${msg}`);
  warned = true;
};

let admin = null;
const firebase = () => {
  if (admin) return admin;
  admin = require("../config/firebase"); // throws when FIREBASE_SERVICE_ACCOUNT_PATH is missing
  return admin;
};

const NO_TABLE = (e) => e && (e.code === "ER_NO_SUCH_TABLE" || /no such table/i.test(e.message || ""));

// last pushed id; the first run starts at the newest existing row (history is never pushed)
const lastPushedId = async (conn) => {
  const [rows] = await conn.query("SELECT last_id FROM notification_push_state WHERE id = 1");
  if (rows[0]) return Number(rows[0].last_id) || 0;
  const [[m]] = await conn.query("SELECT COALESCE(MAX(id), 0) AS m FROM beat_notifications");
  await conn.query("INSERT INTO notification_push_state (id, last_id) VALUES (1, ?)", [Number(m.m) || 0]);
  return Number(m.m) || 0;
};

const short = (s, n) => {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// one push per notification row, to every phone of that user
const pushRows = async (rows, deps) => {
  const { getTokensForUsers, deleteTokens, messaging } = deps;
  const userIds = [...new Set(rows.map((r) => Number(r.user_id)).filter(Boolean))];
  if (!userIds.length) return { sent: 0, failed: 0 };
  const tokensOf = new Map();
  for (const uid of userIds) tokensOf.set(uid, await getTokensForUsers([uid]));

  let sent = 0;
  let failed = 0;
  const bad = [];
  for (const r of rows) {
    const tokens = tokensOf.get(Number(r.user_id)) || [];
    if (!tokens.length) continue;
    const data = {
      kind: "bell",
      notification_id: String(r.id),
      type: String(r.type || ""),
      ref_id: r.ref_id == null ? "" : String(r.ref_id),
      plan_id: r.plan_id == null ? "" : String(r.plan_id),
    };
    const res = await messaging.sendEachForMulticast({
      tokens,
      notification: { title: short(r.title, 120) || "JSC CRM", body: short(r.message, 240) },
      data,
      android: {
        priority: "high",
        notification: {
          channelId: CHANNEL,
          tag: `bell_${r.id}`,
          sound: "default",
          defaultVibrateTimings: true,
          notificationPriority: "PRIORITY_HIGH",
        },
      },
      apns: { payload: { aps: { sound: "default" } } },
    });
    sent += res.successCount;
    failed += res.failureCount;
    res.responses.forEach((x, i) => {
      if (!x.success && x.error && BAD_TOKEN_CODES.includes(x.error.code)) bad.push(tokens[i]);
    });
  }
  if (bad.length) await deleteTokens([...new Set(bad)]);
  return { sent, failed };
};

// one run: returns { pushed rows, sent, failed } (or { skipped })
const runOnce = async (deps = null) => {
  let conn;
  try {
    conn = await db.getConnection();
  } catch (e) {
    return { skipped: "db" };
  }
  let locked = false;
  try {
    const [[l]] = await conn.query("SELECT GET_LOCK(?, 0) AS ok", [LOCK]);
    locked = Number(l.ok) === 1;
    if (!locked) return { skipped: "locked" };

    let last;
    try {
      last = await lastPushedId(conn);
    } catch (e) {
      if (NO_TABLE(e)) {
        warnOnce("table notification_push_state is missing: run sql/EN1_notification_push_state.sql (phone pushes are off)");
        return { skipped: "no_table" };
      }
      throw e;
    }

    const [rows] = await conn.query(
      `SELECT id, user_id, plan_id, ref_id, type, title, message,
              CASE WHEN created_at IS NULL OR created_at >= DATE_SUB(NOW(), INTERVAL ${MAX_AGE_HOURS} HOUR) THEN 1 ELSE 0 END AS is_fresh
         FROM beat_notifications
        WHERE id > ?
        ORDER BY id
        LIMIT ${BATCH}`,
      [last],
    );
    if (!rows.length) return { pushed: 0, sent: 0, failed: 0 };

    // at most once: move the mark first
    const maxId = Number(rows[rows.length - 1].id);
    await conn.query("UPDATE notification_push_state SET last_id = ? WHERE id = 1", [maxId]);

    // age is compared inside the database (same clock as created_at, whatever the time zones)
    const fresh = rows.filter((r) => Number(r.is_fresh) === 1);

    let d = deps;
    if (!d) {
      let messaging;
      try {
        messaging = firebase().messaging();
      } catch (e) {
        warnOnce(`Firebase is not configured (${e.message}): phone pushes are off`);
        return { skipped: "no_firebase" };
      }
      const chat = require("../models/chat.model");
      d = { getTokensForUsers: chat.getTokensForUsers, deleteTokens: chat.deleteTokens, messaging };
    }
    const out = await pushRows(fresh, d);
    return { pushed: fresh.length, ...out };
  } catch (e) {
    console.error("[bell-push] error:", e.message);
    return { skipped: "error" };
  } finally {
    if (locked) {
      try { await conn.query("SELECT RELEASE_LOCK(?)", [LOCK]); } catch (_) { /* ignore */ }
    }
    conn.release();
  }
};

module.exports = { runOnce, pushRows, CHANNEL };

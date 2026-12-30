// services/bellPush.js — NEW (Dec 2026)
// Sends every new in-app (bell) notification to the user's phones as a push, so it shows in the
// Android notification bar while the APK is in the background or closed.
// CHANGED (29 Dec 2026): all three tables the APK notification drawer reads are pushed:
//   beat_notifications  (Business Plan, ABS, Discount, Incentive, Holiday, Leave, Beat ...)  state row 1
//   order_notifications (Sales, Receipt, Credit Note, Purchase / Debit Note approvals)       state row 2
//   demo_notifications  (Product Demo)                                                     state row 3
// (same notification_push_state table of sql/EN1: one row per table, no new SQL)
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
const CHANNEL = "crm_alerts_v2"; // must match the APK (fcm_service.dart) - CHANGED 30 Dec 2026 (own sound)
const SOUND = "universfield"; // NEW (30 Dec 2026): android/app/src/main/res/raw/universfield.mp3 (no extension)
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

// NEW (29 Dec 2026): the tables that are pushed. kind/type/ref go to the APK in the push data.
const SOURCES = [
  {
    key: "beat", stateId: 1, table: "beat_notifications",
    cols: "id, user_id, plan_id, ref_id, type, title, message",
    data: (r) => ({ kind: "bell", type: String(r.type || ""), ref_id: r.ref_id == null ? "" : String(r.ref_id), plan_id: r.plan_id == null ? "" : String(r.plan_id) }),
  },
  {
    key: "order", stateId: 2, table: "order_notifications",
    cols: "id, user_id, approval_id, module_type, notification_category, title, message",
    data: (r) => ({ kind: "order", type: String(r.module_type || ""), category: String(r.notification_category || ""), ref_id: r.approval_id == null ? "" : String(r.approval_id), plan_id: "" }),
  },
  {
    key: "demo", stateId: 3, table: "demo_notifications",
    cols: "id, user_id, demo_id, type, title, message",
    data: (r) => ({ kind: "demo", type: String(r.type || ""), ref_id: r.demo_id == null ? "" : String(r.demo_id), plan_id: "" }),
  },
];
const BEAT = SOURCES[0];

// last pushed id; the first run starts at the newest existing row (history is never pushed)
const lastPushedId = async (conn, src = BEAT) => {
  const [rows] = await conn.query("SELECT last_id FROM notification_push_state WHERE id = ?", [src.stateId]);
  if (rows[0]) return Number(rows[0].last_id) || 0;
  const [[m]] = await conn.query(`SELECT COALESCE(MAX(id), 0) AS m FROM ${src.table}`);
  await conn.query("INSERT INTO notification_push_state (id, last_id) VALUES (?, ?)", [src.stateId, Number(m.m) || 0]);
  return Number(m.m) || 0;
};

// new rows of one table (with is_fresh when the table has created_at)
const noCreatedAt = new Set();
const newRows = async (conn, src, last) => {
  const fresh = `CASE WHEN created_at IS NULL OR created_at >= DATE_SUB(NOW(), INTERVAL ${MAX_AGE_HOURS} HOUR) THEN 1 ELSE 0 END`;
  const q = (withAge) => conn.query(
    `SELECT ${src.cols}, ${withAge ? fresh : "1"} AS is_fresh FROM ${src.table} WHERE id > ? ORDER BY id LIMIT ${BATCH}`,
    [last],
  );
  if (!noCreatedAt.has(src.table)) {
    try {
      const [rows] = await q(true);
      return rows;
    } catch (e) {
      if (!(e && (e.code === "ER_BAD_FIELD_ERROR" || /no such column/i.test(e.message || "")))) throw e;
      noCreatedAt.add(src.table);
    }
  }
  const [rows] = await q(false);
  return rows;
};

const short = (s, n) => {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// one push per notification row, to every phone of that user
const pushRows = async (rows, deps, src = BEAT) => {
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
    const data = { notification_id: String(r.id), ...src.data(r) };
    const res = await messaging.sendEachForMulticast({
      tokens,
      notification: { title: short(r.title, 120) || "JSC CRM", body: short(r.message, 240) },
      data,
      android: {
        priority: "high",
        notification: {
          channelId: CHANNEL,
          tag: `${src.key}_${r.id}`,
          sound: SOUND, // CHANGED (30 Dec 2026): was "default"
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

    let d = deps;
    const total = { pushed: 0, sent: 0, failed: 0 };
    let anyTable = false;
    for (const src of SOURCES) {
      let last;
      try {
        last = await lastPushedId(conn, src);
      } catch (e) {
        if (NO_TABLE(e)) {
          if (/notification_push_state/i.test(e.message || "")) {
            warnOnce("table notification_push_state is missing: run sql/EN1_notification_push_state.sql (phone pushes are off)");
            return { skipped: "no_table" };
          }
          continue; // that notification table does not exist in this database
        }
        throw e;
      }
      anyTable = true;
      const rows = await newRows(conn, src, last);
      if (!rows.length) continue;

      // at most once: move the mark first
      const maxId = Number(rows[rows.length - 1].id);
      await conn.query("UPDATE notification_push_state SET last_id = ? WHERE id = ?", [maxId, src.stateId]);

      // age is compared inside the database (same clock as created_at, whatever the time zones)
      const fresh = rows.filter((r) => Number(r.is_fresh) === 1);
      if (!fresh.length) continue;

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
      const out = await pushRows(fresh, d, src);
      total.pushed += fresh.length;
      total.sent += out.sent;
      total.failed += out.failed;
      total[src.key] = fresh.length;
    }
    if (!anyTable) return { skipped: "no_table" };
    return total;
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

module.exports = { runOnce, pushRows, CHANNEL, SOURCES };

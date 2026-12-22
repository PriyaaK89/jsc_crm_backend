// firebase-admin is initialised once in config/firebase.js (see SETUP_FCM_AND_DEPLOY.md)
const admin = require("../config/firebase"); // ADJUST path
const model = require("../models/chat.model");

const BAD_TOKEN_CODES = [
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
];

const toStringMap = (obj) =>
  Object.fromEntries(Object.entries(obj || {}).map(([k, v]) => [k, String(v)]));

const sendChatPush = async ({ userIds, title, body, data }) => {
  if (!userIds || !userIds.length) return;
  const tokens = await model.getTokensForUsers(userIds);
  console.log(`[chat-push] users=${userIds.join(',')} tokens=${tokens.length}`);
  if (!tokens.length) return;

  const badTokens = [];
  for (let i = 0; i < tokens.length; i += 500) {
    const chunk = tokens.slice(i, i + 500);
    const res = await admin.messaging().sendEachForMulticast({
      tokens: chunk,
      notification: { title, body },
      data: toStringMap(data),
      android: {
        priority: "high",
        // NEW (Package D): channel with the chat tone (the APK creates it); sound = res/raw/chat_tone
        // for Android 7 and older. An APK without this channel shows the push on its default channel.
        notification: {
          channelId: "chat_messages_v2",
          tag: `chat_${data.conversation_id}`,
          sound: "chat_tone",
          defaultVibrateTimings: true,
          notificationPriority: "PRIORITY_HIGH",
        },
      },
      apns: { payload: { aps: { sound: "default", "thread-id": `chat_${data.conversation_id}` } } },
    });
    console.log(`[chat-push] sent ok=${res.successCount} failed=${res.failureCount}`);
    res.responses.forEach((r, idx) => {
      if (!r.success) console.error('[chat-push] error:', r.error && r.error.code, r.error && r.error.message);
      if (!r.success && r.error && BAD_TOKEN_CODES.includes(r.error.code)) badTokens.push(chunk[idx]);
    });
  }
  if (badTokens.length) await model.deleteTokens(badTokens);
};

module.exports = { sendChatPush };
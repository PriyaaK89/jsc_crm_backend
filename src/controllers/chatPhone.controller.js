// NEW — phone number of a chat user, for the call button in an individual chat header
// and next to each member in Group Information (the app opens the phone dialer).
//
// GET /chat/users/:userId/phone
// Allowed only when the logged-in user and that user are BOTH active members of at
// least one common conversation (a direct chat or a group). Anybody else gets 403, so
// phone numbers cannot be read for arbitrary users. No VoIP / calling service is used.
const db = require("../config/db");

exports.getChatUserPhone = async (req, res) => {
  try {
    const me = Number(req.user.id);
    const userId = Number(req.params.userId);
    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid user" });
    }
    if (userId === me) {
      return res.status(400).json({ success: false, message: "You cannot call yourself" });
    }

    const [[shared]] = await db.query(
      `SELECT COUNT(*) AS c
       FROM chat_members a
       JOIN chat_members b ON b.conversation_id = a.conversation_id
       WHERE a.user_id = ? AND a.is_active = 1
         AND b.user_id = ? AND b.is_active = 1`,
      [me, userId],
    );
    if (!Number(shared && shared.c)) {
      return res.status(403).json({
        success: false,
        message: "You can call only people you have a chat or group with",
        code: "NOT_A_CHAT_CONTACT",
      });
    }

    const [[user]] = await db.query(
      `SELECT id, name, contact_no, is_active FROM users WHERE id = ?`,
      [userId],
    );
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    const phone = String(user.contact_no || "").replace(/[^\d+]/g, "");
    if (phone.replace(/\D/g, "").length < 6) {
      return res.status(404).json({
        success: false,
        message: `No phone number is saved for ${user.name || "this user"}`,
        code: "NO_PHONE",
      });
    }
    return res.json({ success: true, data: { user_id: user.id, name: user.name, phone } });
  } catch (err) {
    console.error("getChatUserPhone error:", err);
    return res.status(500).json({ success: false, message: "Could not fetch the phone number" });
  }
};

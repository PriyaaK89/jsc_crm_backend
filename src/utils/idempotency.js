// NEW (stock-ledger) — protection against the same request being saved twice
// (double click, network retry). A screen sends a random request_key (UUID) per form; the
// backend records it in request_idempotency_keys inside the same transaction as the stock
// movements. If the same key arrives again, the first result is returned and nothing is
// posted again. A request without a key (older APKs / screens) works exactly as before.
//
// Concurrency: the unique key (module, request_key) makes a second, simultaneous request
// wait for the first transaction; if the first commits, the second gets the duplicate error
// and returns the saved result; if the first rolls back, the second proceeds normally.
const KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const cleanKey = (v) => {
  const s = v === undefined || v === null ? "" : String(v).trim().toLowerCase();
  return KEY_RE.test(s) ? s : null;
};

// returns { key, replay } — replay is the saved row when this key was already used
const claim = async (conn, module, rawKey, userId) => {
  const key = cleanKey(rawKey);
  if (!key) return { key: null, replay: null };
  try {
    await conn.query(
      `INSERT INTO request_idempotency_keys (module, request_key, user_id) VALUES (?, ?, ?)`,
      [module, key, userId || null],
    );
    return { key, replay: null };
  } catch (e) {
    if (e && e.code === "ER_DUP_ENTRY") {
      const [[row]] = await conn.query(
        `SELECT module, request_key, user_id, reference_id, response_json, created_at
         FROM request_idempotency_keys WHERE module = ? AND request_key = ?`,
        [module, key],
      );
      let response = row ? row.response_json : null;
      if (typeof response === "string") {
        try {
          response = JSON.parse(response);
        } catch (_) {
          /* keep text */
        }
      }
      return { key, replay: row ? { ...row, response_json: response } : { reference_id: null, response_json: null } };
    }
    throw e;
  }
};

const complete = async (conn, module, key, referenceId, response) => {
  if (!key) return;
  await conn.query(
    `UPDATE request_idempotency_keys SET reference_id = ?, response_json = ? WHERE module = ? AND request_key = ?`,
    [referenceId || null, response === undefined ? null : JSON.stringify(response), module, key],
  );
};

module.exports = { cleanKey, claim, complete };

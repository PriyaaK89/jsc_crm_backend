const db = require("../config/db");

// Runs fn() while holding a MySQL named lock (GET_LOCK), so two requests for the same
// key (e.g. two visit submissions of one employee sent at the same moment) run one after
// the other: the second one sees the first one's row and is checked against it.
// The lock lives on its own pooled connection and is always released.
// Throws an error with code LOCK_BUSY when the lock is not free within timeoutSec.
const withNamedLock = async (name, timeoutSec, fn) => {
  const conn = await db.getConnection();
  let locked = false;
  try {
    const [[row]] = await conn.query("SELECT GET_LOCK(?, ?) AS got", [name, timeoutSec]);
    locked = !!row && Number(row.got) === 1;
    if (!locked) {
      const err = new Error("Another request of yours is still being saved. Please try again.");
      err.code = "LOCK_BUSY";
      throw err;
    }
    return await fn();
  } finally {
    if (locked) {
      try {
        await conn.query("SELECT RELEASE_LOCK(?)", [name]);
      } catch (e) {
        console.error("RELEASE_LOCK failed:", name, e.message);
      }
    }
    conn.release();
  }
};

// Same lock for code that cannot be wrapped in a callback: returns release(), which must be
// called in a finally block. Throws LOCK_BUSY like withNamedLock.
const acquireNamedLock = async (name, timeoutSec) => {
  const conn = await db.getConnection();
  try {
    const [[row]] = await conn.query("SELECT GET_LOCK(?, ?) AS got", [name, timeoutSec]);
    if (!row || Number(row.got) !== 1) {
      const err = new Error("Another request of yours is still being saved. Please try again.");
      err.code = "LOCK_BUSY";
      throw err;
    }
  } catch (e) {
    conn.release();
    throw e;
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      await conn.query("SELECT RELEASE_LOCK(?)", [name]);
    } catch (e) {
      console.error("RELEASE_LOCK failed:", name, e.message);
    } finally {
      conn.release();
    }
  };
};

module.exports = { withNamedLock, acquireNamedLock };

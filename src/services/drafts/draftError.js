// services/drafts/draftError.js — NEW (transaction drafts, Dec 2026)
// One error type for every draft problem, carrying the HTTP status and a code the CRM reads.

class DraftError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = "DraftError";
    this.status = status;
    this.code = code;
    this.extra = extra;
    this.isDraftError = true;
  }
}

const isDraftError = (err) => !!(err && err.isDraftError);

// writes the error response; returns true when it was a draft error
const sendDraftError = (res, err) => {
  if (!isDraftError(err)) return false;
  res.status(err.status).json({
    success: false,
    error_type: err.code,
    message: err.message,
    ...err.extra,
  });
  return true;
};

module.exports = { DraftError, isDraftError, sendDraftError };

// services/incentive/incentiveError.js — NEW (Incentive Management, Release 1, Dec 2026)
// One error type for incentive problems: HTTP status + a code the CRM / APK can read.
// Response shape follows the existing modules: { success:false, error_type, message, ... }.

class IncentiveError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = "IncentiveError";
    this.status = status;
    this.code = code;
    this.extra = extra;
    this.isIncentiveError = true;
  }
}

const isIncentiveError = (err) => !!(err && err.isIncentiveError);

// writes the error response; anything unexpected becomes a 500 without internals
const sendIncentiveError = (res, err) => {
  if (isIncentiveError(err)) {
    return res.status(err.status).json({ success: false, error_type: err.code, message: err.message, ...err.extra });
  }
  console.error("[incentive]", err);
  return res.status(500).json({ success: false, error_type: "SERVER_ERROR", message: "Something went wrong. Please try again." });
};

const bad = (message, extra) => new IncentiveError(400, "VALIDATION_ERROR", message, extra);
const notFound = (what = "Record") => new IncentiveError(404, "NOT_FOUND", `${what} not found.`);
const forbidden = (message = "You do not have permission for this action.") => new IncentiveError(403, "PERMISSION_DENIED", message);
const conflict = (code, message, extra) => new IncentiveError(409, code, message, extra);

module.exports = { IncentiveError, isIncentiveError, sendIncentiveError, bad, notFound, forbidden, conflict };

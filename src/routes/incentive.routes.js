// routes/incentive.routes.js — Incentive Management (Dec 2026)
// The only incentive API is Incentive Management, under /incentives/manage/* (registered by
// incentiveManagement.routes.js). The earlier /incentives/* routes and their controller were
// removed once the CRM and the APK moved to the approved design (14 Dec 2026). app.js is
// unchanged: it still mounts this router.
// Every route needs the JWT login (auth middleware); permission and employee-visibility checks
// run on the server for every request.
const express = require("express");

const router = express.Router();

require("./incentiveManagement.routes").register(router);

module.exports = router;

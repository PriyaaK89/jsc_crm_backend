const express = require("express");
// Marketing APK features: automatic for department 2, assigned for other departments
const PM = require("../middleware/permission.middleware");
const { APK } = require("../utils/marketingAccess");
const router = express.Router();

// ⚠ use the SAME auth middleware your other routes use (it must set req.user.id)
const authMiddleware = require("../middleware/auth.middleware");
const c = require("../controllers/beatPlan.controller");
const r = require("../controllers/beatReport.controller");
const h = require("../controllers/beatHistory.controller");
const ba = require("../controllers/beatAttendance.controller");
// NEW (Package C): beat permissions (VIEW_BEATS / CREATE_BEAT / EDIT_BEAT / MANAGE_BEATS)
const { BEAT_CODES: BC } = require("../utils/beatAccess");

router.use(authMiddleware);

// ---------- beats: employee (Day Plan screen) ----------
router.get("/beats/my", PM.requireFeature(APK.BEAT_PLAN), c.getMyBeats); //            beats assigned to me
router.post("/beats/location", PM.requireFeature(APK.BEAT_PLAN), c.addLocation); //    "+ ADD & SELECT LOCATION"

// ---------- beats: Manage Beats screen ----------
//  ⚠ fixed paths (/managed, /team, /parties) must stay ABOVE "/beats/:id"
//  NEW (Package C): the controller checks the beat permissions on every call (Admin / Super Admin
//  pass); a holder of CREATE_BEAT / EDIT_BEAT / MANAGE_BEATS also passes the APK feature gate.
router.get("/team", c.getTeam); //                   is_manager + team members + beat permissions
router.get("/parties", c.searchParties); //          party picker (tehsil_ids= for area beats)
router.get("/beats/managed", c.listManagedBeats); // beats of my team (Admin: all)
// NEW (Package U): Create / Edit Beat areas from the employee's Assign Area rows (CRM + APK);
// the controller checks the beat permissions and the team scope on every call
router.get("/areas/sources", c.areaSources); //      the employee's named territories + unnamed areas
router.get("/areas/tree", c.areaTree); //            District -> Tehsil (authorised parts only)
router.get("/areas/villages", c.areaVillages); //    authorised villages of one tehsil (paged)
router.get("/beats/legacy", c.listLegacyBeats); //   beats with LEGACY (pre-U1) area rows
router.get("/beats/activity", c.listBeatActivity); // NEW (Package V): employees' own beats - created / edited / (de)activated
router.post("/beats", PM.requireFeature(APK.BEAT_PLAN, [BC.CREATE, BC.MANAGE]), c.createBeat); //              create + assign
router.get("/beats/:id", c.getManagedBeat); //       one beat with parties
router.put("/beats/:id", PM.requireFeature(APK.BEAT_PLAN, [BC.EDIT, BC.MANAGE]), c.updateBeat); //           edit / reassign
router.post("/beats/:id/status", PM.requireFeature(APK.BEAT_PLAN, [BC.EDIT, BC.MANAGE]), c.setBeatStatus); // activate / deactivate
// NEW (Package U): explicit conversion of a legacy beat to the new rules
router.get("/beats/:id/convert-preview", PM.requireFeature(APK.BEAT_PLAN, [BC.EDIT, BC.MANAGE]), c.convertPreview);
router.post("/beats/:id/convert", PM.requireFeature(APK.BEAT_PLAN, [BC.EDIT, BC.MANAGE]), c.convertBeat);
// NEW (Package C): area beat — the assigned employee adds parties of the beat's tehsils directly
router.get("/beats/:id/area-parties", PM.requireFeature(APK.BEAT_PLAN, [BC.EDIT, BC.MANAGE]), c.getAreaParties);
router.post("/beats/:id/parties", PM.requireFeature(APK.BEAT_PLAN, [BC.EDIT, BC.MANAGE]), c.addAreaParties);

// ---------- Beat Plan home screen ----------
router.get("/today", c.getToday); //                 today's beat + counts

// ---------- team today (manager) ----------
router.get("/team/today", r.teamToday); //            home preview + Team's Day page

// ---------- reports ----------
router.get("/reports/beat-performance", r.beatPerformance);
router.get("/reports/my-kpis", r.myKpis);
router.get("/reports/party-coverage", r.partyCoverage);
router.get("/reports/recovery-priority", r.recoveryPriority);
router.get("/reports/exceptions", r.exceptions);
router.get("/reports/unmatched-parties", c.unmatchedAreaParties); // NEW (Package C): parties whose area text matches no tehsil

// ---------- beat change requests ----------
//  ⚠ fixed paths must stay ABOVE the ":id" route
router.get("/change-requests/context", PM.requireFeature(APK.BEAT_PLAN), r.changeContext); //  current beat + manager name
router.get("/change-requests/mine", PM.requireFeature(APK.BEAT_PLAN), r.myChangeRequests); //  My Beat Change Requests
router.get("/change-requests/pending", r.pendingChangeRequests); // manager
router.get("/change-requests/history", r.changeHistory); //  admin
router.post("/change-requests", PM.requireFeature(APK.BEAT_PLAN), r.createChangeRequest); //   SUBMIT REQUEST
router.post("/change-requests/:id/decide", r.decideChangeRequest); // manager

// ---------- beat at attendance + party addition requests ----------
//  fixed paths must stay ABOVE the ":id" routes
router.get("/attendance-beats", ba.attendanceBeats); //           beats for the attendance dropdown
router.get("/attendance-beat/today", ba.todayAttendanceBeat); //  beat chosen at today's attendance
router.get("/party-requests/mine", PM.requireFeature(APK.BEAT_PLAN), ba.myPartyRequests); //        employee: my requests
router.get("/party-requests/pending", ba.pendingPartyRequests); // manager: to decide
router.get("/party-requests/history", ba.partyRequestHistory); // manager: all decided / pending
router.post("/party-requests", PM.requireFeature(APK.BEAT_PLAN), ba.createPartyRequest); //         employee: request to add party
router.get("/party-requests/:id", ba.getPartyRequest);
router.post("/party-requests/:id/decide", ba.decidePartyRequest); // manager: approve / reject

// ---------- view beats, plans and history (employee / manager / admin) ----------
router.get("/beat-history/employees", h.employees); //  people I can view
router.get("/beat-history/beats", h.beats); //          assigned beats + parties
router.get("/beat-history/plan-day", h.planDay); //     plan of any date
router.get("/beat-history/plans", h.plans); //          weekly plan history

// ---------- manager: approvals ----------
router.get("/approvals/pending", c.pendingApprovals);

// ---------- employee: weekly plan ----------
router.get("/plans", c.listMyPlans); //                    Weekly Beat Plan list
router.post("/plans", PM.requireFeature(APK.BEAT_PLAN), c.openPlan); //                      "+ New Plan" / open a week
router.get("/plans/:id", c.getPlan); //                    Weekly Plan Editor
router.put("/plans/:id/days/:date", PM.requireFeature(APK.BEAT_PLAN), c.saveDay); //         SAVE DAY PLAN
router.delete("/plans/:id/days/:date", PM.requireFeature(APK.BEAT_PLAN), c.clearDay); //     clear a day
router.post("/plans/:id/submit", PM.requireFeature(APK.BEAT_PLAN), c.submitPlan); //         SUBMIT FOR APPROVAL
router.post("/plans/:id/withdraw", PM.requireFeature(APK.BEAT_PLAN), c.withdrawPlan); //     take back before manager acts

// ---------- manager: decide ----------
router.post("/plans/:id/approve", c.approvePlan);
router.post("/plans/:id/reject", c.rejectPlan);

router.get("/reports/week-compliance", r.weekCompliance);

// ---------- notifications ----------
// ---------- notifications ----------
router.get("/notifications", c.myNotifications);
router.get("/notifications/unread-count", c.unreadNotificationCount);
router.patch("/notifications/read-all", c.markAllNotificationsRead);
router.patch("/notifications/:nid/read", c.markNotificationRead);
router.delete("/notifications", c.deleteAllNotifications);
router.delete("/notifications/:nid", c.deleteNotification);
router.get("/beat-plan-week-summary", c.getWeekSummary);
router.get("/beat/route-overview", c.getRouteOverview)
module.exports = router;
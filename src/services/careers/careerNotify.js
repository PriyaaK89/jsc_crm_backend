// NEW (careers) — "new application" bell notifications, through the existing notification
// table (beat_notifications) and helper (services/leaveNotify.notify), like Leave / Agreement
// requests. plan_id NULL, ref_id = job_applications.id, type CAREER_APPLICATION_NEW.
// The dashboard opens /hr-mgmt/careers/applications?id=<ref_id>.
// Called on the caller's connection, inside the transaction that saves the application, so a
// notification exists only when the application (and its already-uploaded resume) is saved.
const { notify } = require("../leaveNotify");
const R = require("./careerRules");

// active Admin / Super Admin users and active users holding VIEW_JOB_APPLICATIONS
const recipientIds = async (conn) => {
  const [rows] = await conn.query(
    `SELECT DISTINCT u.id
     FROM users u
     LEFT JOIN roles r ON r.id = u.role_id
     WHERE u.is_active = 1
       AND (r.name IN ('ADMIN', 'SUPER_ADMIN')
            OR EXISTS (SELECT 1 FROM user_permissions up
                       JOIN permissions p ON p.id = up.permission_id
                       WHERE up.user_id = u.id AND up.is_allowed = 1 AND p.code = ?))`,
    [R.PERM.VIEW_APPS],
  );
  return rows.map((r) => Number(r.id));
};

const notifyNewApplication = async (conn, { applicationId, candidateName, jobTitle }) => {
  const ids = await recipientIds(conn);
  const what = jobTitle || R.GENERAL_LABEL;
  return notify(conn, ids, {
    type: R.NOTIFY_TYPE,
    title: `New job application: ${what}`,
    message: jobTitle
      ? `${candidateName} applied for ${jobTitle}. Open the application to review the resume.`
      : `${candidateName} submitted a General Application. Open the application to review the resume.`,
    requestId: applicationId,
  });
};

module.exports = { recipientIds, notifyNewApplication };

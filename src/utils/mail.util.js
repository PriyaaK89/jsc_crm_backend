const nodemailer = require("nodemailer");
const { labelsOf } = require("../services/careers/interviewDocuments");

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT || 465),
  secure: process.env.SMTP_SECURE === "true",
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

const FROM = `"${process.env.SMTP_FROM_NAME}" <${process.env.SMTP_FROM_EMAIL}>`;

// ---------------------------------------------------------------- helpers
const escapeHtml = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const oneLine = (s) => String(s ?? "").replace(/[\r\n]+/g, " ").trim();
const multiline = (s) => escapeHtml(s).replace(/\r?\n/g, "<br/>");

// ================================================================== existing mails
// Email: User Registered
exports.sendUserRegisteredMail = async (email, name) => {
  await transporter.sendMail({
    from: FROM,
    to: email,
    subject: "Your account has been created",
    html: `
      <p>Hello <strong>${escapeHtml(name)}</strong>,</p>
      <p>Your employee account has been created successfully.</p>
      <p><strong>Email:</strong> ${escapeHtml(email)}</p>
      <p>Your password will be created by the Admin shortly.</p>
      <p>You will receive another email once your password is set.</p>
      <br/>
      <p>Regards,<br/>HR Team</p>
    `,
  });
};

// Email: IP Access Request Approved
exports.sendIpApprovedMail = async (email, name, ipAddress) => {
  await transporter.sendMail({
    from: FROM,
    to: email,
    subject: "IP Access Request Approved",
    html: `
      <p>Dear <strong>${escapeHtml(name)}</strong>,</p>
      <p>We are pleased to inform you that your IP access request has been reviewed and approved.</p>
      <p><strong>Approved IP Address:</strong> ${escapeHtml(ipAddress)}</p>
      <p>You may now access the system using the approved IP address.</p>
      <p>If you did not raise this request or have any concerns, please contact the IT department immediately.</p>
      <br/>
      <p>Best Regards,<br/>IT Administration Team<br/>HR Management System</p>
    `,
  });
};

// ================================================================== candidate: application status
const COMPANY = "Jamidara Seeds Corporation";
const BRAND_COLOR = "#1F6B45";
const BRAND_LIGHT = "#F3F8F5";

// Content for each status. `showRemarks`: HR remarks are shown to the candidate only where it is useful.
// Interview remarks carry the date / time / venue. Rejection remarks are internal and are never sent.
// Content for each status. HR remarks are shown in the mail for every status.
// Interview Scheduled additionally lists the documents HR selected.
const APPLICATION_STATUS_MAIL = {
  UNDER_REVIEW: {
    label: "Under Review",
    color: "#2B6CB0",
    subject: "Your application is under review",
    preheader: "Our HR team has started reviewing your application.",
    heading: "Your application is under review",
    paragraphs: [
      "Thank you for applying at Jamidara Seeds Corporation. We would like to let you know that our HR team has started reviewing your application.",
      "If your profile matches our requirements, we will contact you with the next steps. Please keep your phone and email accessible.",
    ],
    remarksTitle: "Note from HR",
  },
  SHORTLISTED: {
    label: "Shortlisted",
    color: "#2F855A",
    subject: "You have been shortlisted",
    preheader: "Good news. Your profile has been shortlisted.",
    heading: "Congratulations, you have been shortlisted",
    paragraphs: [
      "We are pleased to inform you that, after reviewing your application, your profile has been shortlisted for the next stage of our selection process.",
      "Our HR team will contact you shortly with further details. Please keep your phone and email accessible.",
    ],
    remarksTitle: "Note from HR",
  },
    INTERVIEW_SCHEDULED: {
    label: "Interview Scheduled",
    color: "#B7791F",
    subject: "Interview invitation",
    preheader: "You are invited for an interview.",
    heading: "You are invited for an interview",
    paragraphs: ["We are pleased to invite you for an interview as part of our selection process."],
    remarksTitle: "Interview details",
    remarksFallback: "Our HR team will share the date, time and venue with you shortly.",
    showDocuments: true,
    carryText: "Please carry a copy of your resume and a valid photo ID",
    closing: "If you are unable to attend at the scheduled time, kindly inform our HR team in advance.",
  },
  SELECTED: {
    label: "Selected",
    color: "#276749",
    subject: "Congratulations, you have been selected",
    preheader: "We are delighted to inform you of your selection.",
    heading: "Congratulations, you have been selected",
    paragraphs: [
      "We are delighted to inform you that you have been selected for the position you applied for at Jamidara Seeds Corporation.",
      "Our HR team will contact you shortly regarding the joining formalities and required documents.",
    ],
    remarksTitle: "Note from HR",
  },
  REJECTED: {
    label: "Not Shortlisted",
    color: "#718096",
    subject: "Update on your application",
    preheader: "An update regarding your application.",
    heading: "An update on your application",
    paragraphs: [
      "Thank you for your interest in Jamidara Seeds Corporation and for the time you invested in applying.",
      "After careful consideration, we regret to inform you that we will not be moving forward with your application at this time.",
      "We appreciate your interest in joining us, wish you every success in your career, and encourage you to apply for future openings that match your profile.",
    ],
    remarksTitle: "Note from HR",
  },
};

const buildApplicationMail = (cfg, { name, jobTitle, reference, remarks, documents }) => {
  const remarkText = remarks ? String(remarks).trim() : "";
  const remarkBody = remarkText || cfg.remarksFallback || "";
  const docLabels = cfg.showDocuments ? labelsOf(documents) : [];

  // "Please carry a copy of your resume and a valid photo ID, Aadhaar Card, PAN Card."
  const carryLine = cfg.showDocuments
    ? `${cfg.carryText}${docLabels.length ? `, ${docLabels.join(", ")}` : ""}.`
    : "";

  // ---------- plain-text version
  const text = [
    `Dear ${oneLine(name)},`,
    "",
    ...cfg.paragraphs.flatMap((p) => [p, ""]),
    ...(remarkBody ? [`${cfg.remarksTitle}:`, remarkBody, ""] : []),
    ...(carryLine ? [carryLine, ""] : []),
    ...(cfg.closing ? [cfg.closing, ""] : []),
    `Position: ${oneLine(jobTitle)}`,
    `Reference: ${oneLine(reference)}`,
    `Status: ${cfg.label}`,
    "",
    "Best Regards,",
    "HR & Administration Team",
    COMPANY,
    "",
    "This is an automated message. Please quote your reference number when contacting our HR team.",
  ].join("\n");

  // ---------- HTML version (table layout + inline styles for email clients)
  const paragraphsHtml = cfg.paragraphs
    .map((p) => `<p style="margin:0 0 14px 0;font-size:15px;line-height:1.7;color:#2D3748;">${p}</p>`)
    .join("");

  const remarksHtml = remarkBody
    ? `
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 18px 0;">
          <tr>
            <td style="background:${BRAND_LIGHT};border-left:4px solid ${BRAND_COLOR};padding:14px 16px;">
              <div style="font-size:12px;font-weight:bold;letter-spacing:.5px;text-transform:uppercase;color:${BRAND_COLOR};margin-bottom:6px;">${cfg.remarksTitle}</div>
              <div style="font-size:15px;line-height:1.6;color:#1A202C;">${multiline(remarkBody)}</div>
            </td>
          </tr>
        </table>`
    : "";

  const carryHtml = carryLine
    ? `<p style="margin:0 0 14px 0;font-size:15px;line-height:1.7;color:#2D3748;">${escapeHtml(carryLine)}</p>`
    : "";

  const closingHtml = cfg.closing
    ? `<p style="margin:0 0 14px 0;font-size:15px;line-height:1.7;color:#2D3748;">${cfg.closing}</p>`
    : "";

  const row = (label, value) => `
    <tr>
      <td style="padding:8px 0;font-size:13px;color:#718096;width:130px;vertical-align:top;">${label}</td>
      <td style="padding:8px 0;font-size:14px;color:#1A202C;font-weight:600;">${value}</td>
    </tr>`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>${escapeHtml(cfg.subject)}</title>
</head>
<body style="margin:0;padding:0;background:#EDF2F7;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(cfg.preheader)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EDF2F7;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#FFFFFF;border-radius:8px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;">

          <tr>
            <td style="background:${BRAND_COLOR};padding:22px 28px;">
              <div style="font-size:20px;font-weight:bold;color:#FFFFFF;">${COMPANY}</div>
              <div style="font-size:12px;color:#C6E3D2;margin-top:2px;">Human Resources</div>
            </td>
          </tr>

          <tr>
            <td style="padding:28px 28px 8px 28px;">
              <div style="display:inline-block;background:${cfg.color};color:#FFFFFF;font-size:12px;font-weight:bold;padding:4px 12px;border-radius:12px;margin-bottom:14px;">${cfg.label}</div>
              <h1 style="margin:0 0 18px 0;font-size:22px;line-height:1.3;color:#1A202C;">${cfg.heading}</h1>
              <p style="margin:0 0 14px 0;font-size:15px;line-height:1.7;color:#2D3748;">Dear <strong>${escapeHtml(name)}</strong>,</p>
              ${paragraphsHtml}
              ${remarksHtml}
              ${carryHtml}
              ${closingHtml}
            </td>
          </tr>

          <tr>
            <td style="padding:0 28px 8px 28px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #E2E8F0;border-bottom:1px solid #E2E8F0;">
                ${row("Position", escapeHtml(jobTitle))}
                ${row("Reference no.", escapeHtml(reference))}
                ${row("Current status", cfg.label)}
              </table>
            </td>
          </tr>

          <tr>
            <td style="padding:20px 28px 28px 28px;">
              <p style="margin:0;font-size:15px;line-height:1.7;color:#2D3748;">
                Best Regards,<br/>
                <strong>HR &amp; Administration Team</strong><br/>
                ${COMPANY}
              </p>
            </td>
          </tr>

          <tr>
            <td style="background:#F7FAFC;padding:14px 28px;font-size:11px;line-height:1.6;color:#A0AEC0;">
              This is an automated message regarding your job application. Please quote your reference number when contacting our HR team.
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { html, text };
};

// Returns { sent: true } | { sent: false, skipped: true }. Throws on SMTP failure.
exports.sendApplicationStatusMail = async ({ email, name, status, jobTitle, reference, remarks, documents }) => {
  const cfg = APPLICATION_STATUS_MAIL[status];
  if (!cfg) return { sent: false, skipped: true }; // e.g. NEW: no template, nothing is sent
  if (!email) throw new Error("Candidate email is missing");

  const { html, text } = buildApplicationMail(cfg, { name, jobTitle, reference, remarks, documents });

  const info = await transporter.sendMail({
    from: FROM,
    to: email,
    replyTo: process.env.HR_REPLY_TO || process.env.SMTP_FROM_EMAIL,
    subject: `${cfg.subject} | ${COMPANY}`,
    text,
    html,
  });

  if (info && Array.isArray(info.rejected) && info.rejected.length > 0) {
    throw new Error(`Mail server rejected the address: ${info.rejected.join(", ")}`);
  }
  return { sent: true };
};
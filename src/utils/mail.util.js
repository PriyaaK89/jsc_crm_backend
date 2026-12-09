const nodemailer = require("nodemailer");

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT || 465),
  secure: process.env.SMTP_SECURE === "true",

  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS
  }
});

// Email: User Registered
exports.sendUserRegisteredMail = async (email, name) => {
  await transporter.sendMail({
    from: `"${process.env.SMTP_FROM_NAME}" <${process.env.SMTP_FROM_EMAIL}>`,
    to: email,
    subject: "Welcome to Jamidara Seeds Corporation | Account Created Successfully",
    html: `
      <div style="font-family: Arial, sans-serif; color: #333; line-height: 1.6; max-width: 600px; margin: auto;">

        <h2 style="color: #1F6B45;">Welcome to Jamidara Seeds Corporation!</h2>

        <p>Dear <strong>${name}</strong>,</p>

        <p>
          We are pleased to inform you that your employee account
          has been successfully created in the Jamidara Seeds Corporation
          CRM system.
        </p>

        <p>
          Your registered email address is:
          <strong>${email}</strong>
        </p>

        <p>
          You can use this email address for your official CRM
          account communication and access.
        </p>

        <p>
          For login assistance or any account-related queries,
          please contact your HR or IT Administration team.
        </p>

        <p>
          We welcome you to Jamidara Seeds Corporation and look
          forward to having you as part of our team.
        </p>

        <br/>

        <p>
          Best Regards,<br/>
          <strong>HR & Administration Team</strong><br/>
          Jamidara Seeds Corporation
        </p>

      </div>
    `
  });
};


// Email: User Registered
exports.sendUserRegisteredMail = async (email, name) => {
  await transporter.sendMail({
    from: `"${process.env.SMTP_FROM_NAME}" <${process.env.SMTP_FROM_EMAIL}>`,
    to: email,
    subject: "Your account has been created",
    html: `
      <p>Hello <strong>${name}</strong>,</p>
      <p>Your employee account has been created successfully.</p>
      <p><strong>Email:</strong> ${email}</p>
      <p>Your password will be created by the Admin shortly.</p>
      <p>You will receive another email once your password is set.</p>
      <br/>
      <p>Regards,<br/>HR Team</p>
    `
  });
};

// Email: IP Access Request Approved
exports.sendIpApprovedMail = async (email, name, ipAddress) => {
  await transporter.sendMail({
    from: `"${process.env.SMTP_FROM_NAME}" <${process.env.SMTP_FROM_EMAIL}>`,
    to: email,
    subject: "IP Access Request Approved",
    html: `
      <p>Dear <strong>${name}</strong>,</p>

      <p>We are pleased to inform you that your IP access request has been reviewed and approved.</p>

      <p><strong>Approved IP Address:</strong> ${ipAddress}</p>

      <p>You may now access the system using the approved IP address.</p>

      <p>If you did not raise this request or have any concerns, please contact the IT department immediately.</p>

      <br/>

      <p>Best Regards,<br/>
      IT Administration Team<br/>
      HR Management System</p>
    `
  });
};

const escapeHtml = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

// Content per status. `showRemarks` = whether HR remarks are shown to the candidate.
const APPLICATION_STATUS_MAIL = {
  UNDER_REVIEW: {
    subject: "Your application is under review",
    heading: "Application Under Review",
    body: "Our HR team has started reviewing your application. We will get in touch with you if your profile matches our requirement.",
    showRemarks: false,
  },
  SHORTLISTED: {
    subject: "Congratulations! You have been shortlisted",
    heading: "You Have Been Shortlisted",
    body: "We are pleased to inform you that your profile has been shortlisted. Our HR team will contact you shortly with the next steps.",
    showRemarks: false,
  },
  INTERVIEW_SCHEDULED: {
    subject: "Interview scheduled | Jamidara Seeds Corporation",
    heading: "Interview Scheduled",
    body: "We would like to invite you for an interview. Please find the details below.",
    showRemarks: true,
  },
  SELECTED: {
    subject: "Congratulations! You have been selected",
    heading: "You Have Been Selected",
    body: "We are delighted to inform you that you have been selected. Our HR team will contact you with the further formalities.",
    showRemarks: false,
  },
  REJECTED: {
    subject: "Update on your application",
    heading: "Application Update",
    body: "Thank you for your interest in Jamidara Seeds Corporation and for the time you invested in applying. After careful consideration, we will not be moving forward with your application at this time. We wish you all the best in your career, and you are welcome to apply for future openings.",
    showRemarks: false,
  },
};

// Email: Job application status changed (to the candidate)
// Email: Job application status changed (to the candidate)
// Returns { sent: true } | { sent: false, skipped: true } ; throws on SMTP failure.
exports.sendApplicationStatusMail = async ({ email, name, status, jobTitle, reference, remarks }) => {
  const cfg = APPLICATION_STATUS_MAIL[status];
  if (!cfg) return { sent: false, skipped: true };   // no template for this status
  if (!email) throw new Error("Candidate email is missing");

  const remarkBlock =
    cfg.showRemarks && remarks
      ? `<div style="background:#F3F8F5;border-left:4px solid #1F6B45;padding:10px 14px;margin:14px 0;white-space:pre-wrap;">${escapeHtml(remarks)}</div>`
      : "";

  const info = await transporter.sendMail({
    from: `"${process.env.SMTP_FROM_NAME}" <${process.env.SMTP_FROM_EMAIL}>`,
    to: email,
    subject: cfg.subject,
    html: `
      <div style="font-family: Arial, sans-serif; color: #333; line-height: 1.6; max-width: 600px; margin: auto;">
        <h2 style="color: #1F6B45;">${cfg.heading}</h2>
        <p>Dear <strong>${escapeHtml(name)}</strong>,</p>
        <p>${cfg.body}</p>
        ${remarkBlock}
        <p>
          <strong>Applied for:</strong> ${escapeHtml(jobTitle)}<br/>
          <strong>Reference:</strong> ${escapeHtml(reference)}
        </p>
        <br/>
        <p>
          Best Regards,<br/>
          <strong>HR &amp; Administration Team</strong><br/>
          Jamidara Seeds Corporation
        </p>
      </div>
    `,
  });

  if (info && Array.isArray(info.rejected) && info.rejected.length > 0) {
    throw new Error(`Mail server rejected the address: ${info.rejected.join(", ")}`);
  }
  return { sent: true };
};

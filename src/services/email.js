
// AVENIX email delivery service (Gmail SMTP / Nodemailer)
// Never log SMTP passwords, OTP values, or full recipient addresses.

require("../config/env");
const nodemailer = require("nodemailer");

let transporter;
let verificationPromise;

function clean(value) {
  return String(value ?? "").trim();
}

function getSmtpConfig() {
  const host = clean(process.env.SMTP_HOST);
  const user = clean(process.env.SMTP_USER);
  const pass = clean(process.env.SMTP_PASS).replace(/\s+/g, "");
  const port = Number(process.env.SMTP_PORT || 465);
  const secure = String(
    process.env.SMTP_SECURE ?? (port === 465)
  ).toLowerCase() === "true";

  const missing = [];

  if (!host) missing.push("SMTP_HOST");
  if (!user) missing.push("SMTP_USER");
  if (!pass) missing.push("SMTP_PASS");

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid SMTP_PORT.");
  }

  if (missing.length) {
    throw new Error(
      `Missing SMTP configuration: ${missing.join(", ")}.`
    );
  }

  return { host, port, secure, user, pass };
}

function getTransporter() {
  if (transporter) return transporter;

  const cfg = getSmtpConfig();

  transporter = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: {
      user: cfg.user,
      pass: cfg.pass
    },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 20000,
    tls: {
      minVersion: "TLSv1.2"
    },
    logger: false,
    debug: false
  });

  return transporter;
}

async function verifySmtp() {
  if (!verificationPromise) {
    verificationPromise = getTransporter()
      .verify()
      .catch(error => {
        verificationPromise = null;
        transporter = null;
        throw error;
      });
  }

  return verificationPromise;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

function getSafeError(error) {
  return {
    code: error?.code || "UNKNOWN",
    command: error?.command || null,
    responseCode: error?.responseCode || null,
    message: error?.message || "Unknown SMTP error"
  };
}

async function sendOtp(email, otp, purpose, intro) {
  const cfg = getSmtpConfig();
  const mailer = getTransporter();

  const brand = clean(process.env.APP_NAME) || "AVENIX";
  const ttlMinutes = Math.max(
    1,
    Number(process.env.OTP_TTL_MINUTES || 10)
  );

  const recipient = clean(email);
  const from = clean(process.env.MAIL_FROM) ||
    `${brand} <${cfg.user}>`;

  if (!recipient) {
    throw new Error("Recipient email is empty.");
  }

  if (!/^\d{6}$/.test(String(otp))) {
    throw new Error("OTP must be exactly 6 digits.");
  }

  try {
    await verifySmtp();

    const result = await mailer.sendMail({
      from,
      to: recipient,
      subject: `${brand} ${purpose} code`,

      text:
        `${intro}\n\n` +
        `Your ${brand} code is ${otp}. ` +
        `It expires in ${ttlMinutes} minutes. ` +
        `Never share this code with anyone.`,

      html: `
        <!doctype html>
        <html>
        <body style="margin:0;background:#090d18;font-family:Arial,sans-serif;color:#eaf0ff;padding:32px 12px">
          <div style="max-width:520px;margin:auto;background:#111a2c;border:1px solid #263653;border-radius:20px;padding:32px">
            <div style="font-size:13px;letter-spacing:4px;color:#8fa7d4;font-weight:bold">
              ${escapeHtml(brand.toUpperCase())}
            </div>

            <h1 style="font-size:25px;margin:22px 0 8px">
              ${escapeHtml(purpose)}
            </h1>

            <p style="color:#b8c5dc;line-height:1.6">
              ${escapeHtml(intro)}
            </p>

            <div style="background:#1b2942;border:1px solid #344a70;border-radius:14px;text-align:center;padding:22px;margin:24px 0;font-size:36px;font-weight:800;letter-spacing:10px;color:#fff">
              ${escapeHtml(otp)}
            </div>

            <p style="color:#b8c5dc;line-height:1.6">
              This code expires in <b>${ttlMinutes} minutes</b>.
              Never share it with anyone.
            </p>

            <p style="color:#7586a5;font-size:12px">
              If you did not request this code, ignore this email.
            </p>
          </div>
        </body>
        </html>
      `
    });

    if (!result.accepted || result.accepted.length === 0) {
      const error = new Error(
        "SMTP server did not accept the recipient address."
      );
      error.code = "EENVELOPE";
      error.rejected = result.rejected;
      throw error;
    }

    console.log(
      `[EMAIL] OTP email accepted by SMTP. ` +
      `messageId=${result.messageId || "unknown"}; ` +
      `accepted=${result.accepted.length}; ` +
      `rejected=${result.rejected?.length || 0}`
    );

    return {
      messageId: result.messageId,
      accepted: result.accepted,
      rejected: result.rejected
    };

  } catch (error) {
    console.error("[EMAIL] OTP delivery failed:", getSafeError(error));
    throw error;
  }
}

function sendVerificationOtp(
  email,
  otp,
  purpose = "Verify your email"
) {
  return sendOtp(
    email,
    otp,
    purpose,
    "Enter this code to finish creating your account."
  );
}

function sendLoginOtp(email, otp) {
  return sendOtp(
    email,
    otp,
    "Your login verification",
    "Enter this code to complete signing in to your account."
  );
}

module.exports = {
  sendVerificationOtp,
  sendLoginOtp,
  verifySmtp
};

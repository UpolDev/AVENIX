require("../config/env");
const nodemailer = require("nodemailer");

let transporter;
function getTransporter() {
  const required = ["SMTP_HOST", "SMTP_USER", "SMTP_PASS"];
  const missing = required.filter(key => !process.env[key]);
  if (missing.length) throw new Error(`Missing email configuration: ${missing.join(", ")}`);
  if (!transporter) transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 465),
    secure: String(process.env.SMTP_SECURE || "true") === "true",
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    pool: true, maxConnections: 3, maxMessages: 50
  });
  return transporter;
}

async function sendOtp(email, otp, purpose, intro) {
  const brand = process.env.APP_NAME || "AVENIX";
  const ttlMinutes = Math.max(1, Number(process.env.OTP_TTL_MINUTES || 10));
  const from = process.env.MAIL_FROM || process.env.SMTP_USER;
  await getTransporter().sendMail({
    from, to: email, subject: `${brand} ${purpose} code`,
    text: `${intro}\n\nYour ${brand} code is ${otp}. It expires in ${ttlMinutes} minutes. Never share this code with anyone. If you did not request it, ignore this email.`,
    html: `<!doctype html><html><body style="margin:0;background:#090d18;font-family:Arial,sans-serif;color:#eaf0ff;padding:32px 12px"><div style="max-width:520px;margin:auto;background:#111a2c;border:1px solid #263653;border-radius:20px;padding:32px"><div style="font-size:13px;letter-spacing:4px;color:#8fa7d4;font-weight:bold">${brand.toUpperCase()}</div><h1 style="font-size:25px;margin:22px 0 8px">${purpose}</h1><p style="color:#b8c5dc;line-height:1.6">${intro}</p><div style="background:#1b2942;border:1px solid #344a70;border-radius:14px;text-align:center;padding:22px;margin:24px 0;font-size:36px;font-weight:800;letter-spacing:10px;color:#fff">${otp}</div><p style="color:#b8c5dc;line-height:1.6">This code expires in <b>${ttlMinutes} minutes</b>. Never share it with anyone, including ${brand} staff.</p><p style="color:#7586a5;font-size:12px">If you did not request this code, you can safely ignore this email.</p></div></body></html>`
  });
}

function sendVerificationOtp(email, otp, purpose = "Verify your email") {
  return sendOtp(email, otp, purpose, "Enter this code to finish creating your account.");
}
function sendLoginOtp(email, otp) {
  return sendOtp(email, otp, "Your login verification", "Enter this code to complete signing in to your account.");
}
module.exports = { sendVerificationOtp, sendLoginOtp };

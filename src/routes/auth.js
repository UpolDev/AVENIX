const router = require("express").Router();
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const { z } = require("zod");
const prisma = require("../config/prisma");
const asyncHandler = require("../utils/asyncHandler");
const { auth } = require("../middleware/auth");
const { sendVerificationOtp, sendLoginOtp } = require("../services/email");

require("../config/env");
const OTP_TTL_MS = Math.max(1, Number(process.env.OTP_TTL_MINUTES || 10)) * 60 * 1000;
const RESEND_WAIT_MS = Math.max(1, Number(process.env.OTP_RESEND_SECONDS || 60)) * 1000;
const MAX_ATTEMPTS = Math.max(1, Number(process.env.OTP_MAX_ATTEMPTS || 5));
const APP_NAME = process.env.APP_NAME || "AVENIX";
const otpSchema = z.string().regex(/^\d{6}$/, "Code must be exactly 6 digits");

function createAccessToken(userId) {
  return jwt.sign({ sub: userId, type: "access" }, process.env.JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES_IN || "7d" });
}
function newOtp() { return String(crypto.randomInt(100000, 1000000)); }
async function hashOtp(otp) { return bcrypt.hash(otp, 12); }
function publicUser(user) {
  return { id: user.id, username: user.username, email: user.email, displayName: user.displayName, avatarUrl: user.avatarUrl, role: user.role };
}
async function deliverRegisterOtp(pending) {
  const otp = newOtp();
  await prisma.pendingRegistration.update({
    where: { id: pending.id },
    data: { otpHash: await hashOtp(otp), expiresAt: new Date(Date.now() + OTP_TTL_MS), attempts: 0, createdAt: new Date() }
  });
  await sendVerificationOtp(pending.email, otp, `${APP_NAME} account registration`);
}
async function deliverLoginOtp(user) {
  const otp = newOtp();
  const otpHash = await hashOtp(otp);
  const expiresAt = new Date(Date.now() + OTP_TTL_MS);
  await prisma.loginOtp.upsert({
    where: { userId: user.id },
    create: { userId: user.id, otpHash, expiresAt, attempts: 0 },
    update: { otpHash, expiresAt, attempts: 0, createdAt: new Date() }
  });
  await sendLoginOtp(user.email, otp);
}
function otpError(record) {
  if (!record) return "No active code. Request a new code.";
  if (record.expiresAt <= new Date()) return "Code expired. Request a new code.";
  if (record.attempts >= MAX_ATTEMPTS) return "Too many incorrect attempts. Request a new code.";
  return null;
}

// Registration is pending until the email OTP is verified. No User row is created before verification.
router.post("/register", asyncHandler(async (req, res) => {
  const data = z.object({
    username: z.string().trim().min(3).max(24).regex(/^[a-zA-Z0-9_]+$/),
    email: z.string().trim().email().max(254),
    password: z.string().min(8).max(128),
    displayName: z.string().trim().max(50).optional()
  }).parse(req.body);
  const email = data.email.toLowerCase();
  const username = data.username.toLowerCase();
  const [existingUser, existingPending] = await Promise.all([
    prisma.user.findFirst({ where: { OR: [{ email }, { username }] } }),
    prisma.pendingRegistration.findFirst({ where: { OR: [{ email }, { username }] } })
  ]);
  if (existingUser) return res.status(409).json({ error: "Email or username is already registered" });
  if (existingPending && (existingPending.email !== email || existingPending.username !== username)) {
    return res.status(409).json({ error: "Email or username is reserved by a pending registration. Use its resend flow or wait for it to expire." });
  }

  const passwordHash = await bcrypt.hash(data.password, 12);
  const adminEmail = (process.env.ADMIN_EMAIL || "").toLowerCase();
  const otp = newOtp();
  const payload = {
    username, email, passwordHash, displayName: data.displayName || null,
    role: adminEmail && email === adminEmail ? "ADMIN" : "USER",
    otpHash: await hashOtp(otp), expiresAt: new Date(Date.now() + OTP_TTL_MS), attempts: 0
  };
  const pending = existingPending
    ? await prisma.pendingRegistration.update({ where: { id: existingPending.id }, data: { ...payload, createdAt: new Date() } })
    : await prisma.pendingRegistration.create({ data: payload });

  try {
    await sendVerificationOtp(email, otp, `${APP_NAME} account registration`);
  } catch (error) {
    console.error("Registration OTP delivery failed:", error.message);
    return res.status(503).json({ success: false, code: "EMAIL_DELIVERY_FAILED", message: "Your registration is pending. Fix the SMTP settings and request a new registration code." });
  }
  res.status(202).json({ success: true, stage: "EMAIL_VERIFICATION", email, expiresInSeconds: Math.floor(OTP_TTL_MS / 1000), message: `A 6-digit verification code was sent. Submit it to finish creating your ${APP_NAME} account.` });
}));

router.post("/verify-email", asyncHandler(async (req, res) => {
  const data = z.object({ email: z.string().trim().email(), otp: otpSchema }).parse(req.body);
  const email = data.email.toLowerCase();
  const pending = await prisma.pendingRegistration.findUnique({ where: { email } });
  if (!pending) return res.status(400).json({ error: "Registration not found or already completed. Register again." });
  const issue = otpError(pending);
  if (issue) {
    if (pending.expiresAt <= new Date() || pending.attempts >= MAX_ATTEMPTS) await prisma.pendingRegistration.delete({ where: { id: pending.id } });
    return res.status(400).json({ error: issue });
  }
  const valid = await bcrypt.compare(data.otp, pending.otpHash);
  if (!valid) {
    const updated = await prisma.pendingRegistration.update({ where: { id: pending.id }, data: { attempts: { increment: 1 } } });
    if (updated.attempts >= MAX_ATTEMPTS) await prisma.pendingRegistration.delete({ where: { id: pending.id } });
    return res.status(400).json({ error: updated.attempts >= MAX_ATTEMPTS ? "Too many incorrect attempts. Start registration again." : "Incorrect verification code." });
  }

  const user = await prisma.$transaction(async tx => {
    const created = await tx.user.create({ data: {
      username: pending.username, email: pending.email, passwordHash: pending.passwordHash,
      displayName: pending.displayName, role: pending.role, emailVerified: true
    } });
    await tx.pendingRegistration.delete({ where: { id: pending.id } });
    return created;
  });
  const token = createAccessToken(user.id);
  res.status(201).json({ success: true, message: `${APP_NAME} account created and email verified.`, user: publicUser(user), token, tokenType: "Bearer" });
}));

router.post("/resend-otp", asyncHandler(async (req, res) => {
  const data = z.object({ email: z.string().trim().email() }).parse(req.body);
  const pending = await prisma.pendingRegistration.findUnique({ where: { email: data.email.toLowerCase() } });
  if (!pending) return res.json({ success: true, message: "If a pending registration exists, a new code can be sent." });
  if (Date.now() - pending.createdAt.getTime() < RESEND_WAIT_MS) return res.status(429).json({ error: "Please wait before requesting another code." });
  try { await deliverRegisterOtp(pending); }
  catch (error) { console.error("Registration OTP resend failed:", error.message); return res.status(503).json({ error: "Email delivery failed. Try again later." }); }
  res.json({ success: true, message: "A new registration code has been sent." });
}));

// Login is a two-step flow: verify password, email a fresh OTP, then issue the JWT.
router.post("/login", asyncHandler(async (req, res) => {
  const data = z.object({ email: z.string().trim().email(), password: z.string().min(1).max(128) }).parse(req.body);
  const email = data.email.toLowerCase();
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user || !user.isActive || !user.emailVerified || !(await bcrypt.compare(data.password, user.passwordHash))) {
    return res.status(401).json({ error: "Invalid email or password" });
  }
  try { await deliverLoginOtp(user); }
  catch (error) { console.error("Login OTP delivery failed:", error.message); return res.status(503).json({ error: "Could not send login code. Please try again later." }); }
  res.status(202).json({ success: true, stage: "LOGIN_OTP", email, expiresInSeconds: Math.floor(OTP_TTL_MS / 1000), message: "A login verification code was sent to your registered email." });
}));

router.post("/verify-login-otp", asyncHandler(async (req, res) => {
  const data = z.object({ email: z.string().trim().email(), otp: otpSchema }).parse(req.body);
  const user = await prisma.user.findUnique({ where: { email: data.email.toLowerCase() } });
  if (!user || !user.isActive || !user.emailVerified) return res.status(401).json({ error: "Invalid login verification request" });
  const record = await prisma.loginOtp.findUnique({ where: { userId: user.id } });
  const issue = otpError(record);
  if (issue) {
    if (record && (record.expiresAt <= new Date() || record.attempts >= MAX_ATTEMPTS)) await prisma.loginOtp.deleteMany({ where: { userId: user.id } });
    return res.status(400).json({ error: issue });
  }
  if (!(await bcrypt.compare(data.otp, record.otpHash))) {
    const updated = await prisma.loginOtp.update({ where: { userId: user.id }, data: { attempts: { increment: 1 } } });
    if (updated.attempts >= MAX_ATTEMPTS) await prisma.loginOtp.deleteMany({ where: { userId: user.id } });
    return res.status(400).json({ error: updated.attempts >= MAX_ATTEMPTS ? "Too many incorrect attempts. Start login again." : "Incorrect verification code." });
  }
  await prisma.$transaction([
    prisma.loginOtp.delete({ where: { userId: user.id } }),
    prisma.user.update({ where: { id: user.id }, data: { lastSeenAt: new Date(), status: "ONLINE" } })
  ]);
  res.json({ success: true, message: "Login successful.", user: publicUser(user), token: createAccessToken(user.id), tokenType: "Bearer" });
}));

router.post("/resend-login-otp", asyncHandler(async (req, res) => {
  const data = z.object({ email: z.string().trim().email(), password: z.string().min(1).max(128) }).parse(req.body);
  const user = await prisma.user.findUnique({ where: { email: data.email.toLowerCase() } });
  if (!user || !user.isActive || !user.emailVerified || !(await bcrypt.compare(data.password, user.passwordHash))) return res.status(401).json({ error: "Invalid email or password" });
  const record = await prisma.loginOtp.findUnique({ where: { userId: user.id } });
  if (record && Date.now() - record.createdAt.getTime() < RESEND_WAIT_MS) return res.status(429).json({ error: "Please wait 60 seconds before requesting another code." });
  try { await deliverLoginOtp(user); }
  catch (error) { console.error("Login OTP resend failed:", error.message); return res.status(503).json({ error: "Email delivery failed. Try again later." }); }
  res.json({ success: true, message: "A new login code has been sent." });
}));

router.post("/logout", auth, asyncHandler(async (req, res) => {
  await prisma.user.update({ where: { id: req.user.id }, data: { status: "OFFLINE", lastSeenAt: new Date() } });
  res.json({ success: true, message: "Logged out on this client. Discard the bearer token." });
}));

router.get("/me", auth, asyncHandler(async (req, res) => {
  const user = await prisma.user.findUnique({
    where: { id: req.user.id },
    select: { id: true, username: true, email: true, emailVerified: true, displayName: true, bio: true, avatarUrl: true, role: true, status: true, customStatus: true, lastSeenAt: true, createdAt: true }
  });
  res.json({ user });
}));


// Password recovery: request a code, then verify it while setting a new password.
async function issueActionOtp(user, purpose, subject, intro) {
  const otp = newOtp();
  await prisma.accountActionOtp.upsert({
    where: { userId_purpose: { userId: user.id, purpose } },
    create: { userId: user.id, purpose, otpHash: await hashOtp(otp), expiresAt: new Date(Date.now() + OTP_TTL_MS), attempts: 0 },
    update: { otpHash: await hashOtp(otp), expiresAt: new Date(Date.now() + OTP_TTL_MS), attempts: 0, createdAt: new Date() }
  });
  await sendVerificationOtp(user.email, otp, subject, intro);
}

async function checkActionOtp(userId, purpose, otp) {
  const record = await prisma.accountActionOtp.findUnique({ where: { userId_purpose: { userId, purpose } } });
  const issue = otpError(record);
  if (issue) return { ok: false, message: issue };
  if (!(await bcrypt.compare(otp, record.otpHash))) {
    const updated = await prisma.accountActionOtp.update({ where: { id: record.id }, data: { attempts: { increment: 1 } } });
    if (updated.attempts >= MAX_ATTEMPTS) await prisma.accountActionOtp.deleteMany({ where: { userId, purpose } });
    return { ok: false, message: updated.attempts >= MAX_ATTEMPTS ? "Too many incorrect attempts. Request a new code." : "Incorrect verification code." };
  }
  return { ok: true, record };
}

async function resendActionOtp(user, purpose, subject, intro) {
  const record = await prisma.accountActionOtp.findUnique({ where: { userId_purpose: { userId: user.id, purpose } } });
  if (record && Date.now() - record.createdAt.getTime() < RESEND_WAIT_MS) {
    const wait = Math.ceil((RESEND_WAIT_MS - (Date.now() - record.createdAt.getTime())) / 1000);
    return { limited: true, wait };
  }
  await issueActionOtp(user, purpose, subject, intro);
  return { limited: false };
}

router.post("/forgot-password", asyncHandler(async (req, res) => {
  const data = z.object({ email: z.string().trim().email() }).parse(req.body);
  const user = await prisma.user.findUnique({ where: { email: data.email.toLowerCase() } });
  // Same response whether or not the email exists, to reduce account enumeration.
  if (user && user.isActive && user.emailVerified) {
    try { await issueActionOtp(user, "PASSWORD_RESET", "Password reset", "Use this code to reset your AVENIX password."); }
    catch (error) { console.error("Password reset OTP delivery failed:", error.message); return res.status(503).json({ error: "Email delivery failed. Try again later." }); }
  }
  res.status(202).json({ success: true, stage: "PASSWORD_RESET_OTP", message: "If an active account exists for this email, a password reset code has been sent." });
}));

router.post("/resend-forgot-password-otp", asyncHandler(async (req, res) => {
  const data = z.object({ email: z.string().trim().email() }).parse(req.body);
  const user = await prisma.user.findUnique({ where: { email: data.email.toLowerCase() } });
  if (user && user.isActive && user.emailVerified) {
    try {
      const result = await resendActionOtp(user, "PASSWORD_RESET", "Password reset", "Use this new code to reset your AVENIX password.");
      if (result.limited) return res.status(429).json({ error: `Please wait ${result.wait} seconds before requesting another code.` });
    } catch (error) { console.error("Password reset OTP resend failed:", error.message); return res.status(503).json({ error: "Email delivery failed. Try again later." }); }
  }
  res.json({ success: true, message: "If an active account exists, a new password reset code has been sent." });
}));

router.post("/reset-password", asyncHandler(async (req, res) => {
  const data = z.object({ email: z.string().trim().email(), otp: otpSchema, newPassword: z.string().min(8).max(128) }).parse(req.body);
  const user = await prisma.user.findUnique({ where: { email: data.email.toLowerCase() } });
  if (!user || !user.isActive || !user.emailVerified) return res.status(400).json({ error: "Invalid or expired password reset request." });
  const checked = await checkActionOtp(user.id, "PASSWORD_RESET", data.otp);
  if (!checked.ok) return res.status(400).json({ error: checked.message });
  const passwordHash = await bcrypt.hash(data.newPassword, 12);
  await prisma.$transaction([
    prisma.user.update({ where: { id: user.id }, data: { passwordHash } }),
    prisma.accountActionOtp.deleteMany({ where: { userId: user.id, purpose: "PASSWORD_RESET" } }),
    prisma.loginOtp.deleteMany({ where: { userId: user.id } })
  ]);
  res.json({ success: true, message: "Password reset successful. Log in again using your new password; a login code will be required." });
}));

// Account deletion is a verified, irreversible soft-delete. Historical messages remain
// for conversation integrity, but identifying account fields are anonymized.
router.post("/request-account-deletion", auth, asyncHandler(async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (!user || !user.isActive) return res.status(404).json({ error: "Account not found." });
  try { await issueActionOtp(user, "ACCOUNT_DELETE", "Confirm account deletion", "Enter this code to confirm deletion of your AVENIX account. This action cannot be undone."); }
  catch (error) { console.error("Account deletion OTP delivery failed:", error.message); return res.status(503).json({ error: "Email delivery failed. Try again later." }); }
  res.status(202).json({ success: true, stage: "ACCOUNT_DELETE_OTP", message: "A confirmation code has been sent to your registered email." });
}));

router.post("/resend-account-deletion-otp", auth, asyncHandler(async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (!user || !user.isActive) return res.status(404).json({ error: "Account not found." });
  try {
    const result = await resendActionOtp(user, "ACCOUNT_DELETE", "Confirm account deletion", "Enter this new code to confirm deletion of your AVENIX account.");
    if (result.limited) return res.status(429).json({ error: `Please wait ${result.wait} seconds before requesting another code.` });
  } catch (error) { console.error("Account deletion OTP resend failed:", error.message); return res.status(503).json({ error: "Email delivery failed. Try again later." }); }
  res.json({ success: true, message: "A new account deletion code has been sent." });
}));

router.post("/confirm-account-deletion", auth, asyncHandler(async (req, res) => {
  const data = z.object({ otp: otpSchema }).parse(req.body);
  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (!user || !user.isActive) return res.status(404).json({ error: "Account not found." });
  const checked = await checkActionOtp(user.id, "ACCOUNT_DELETE", data.otp);
  if (!checked.ok) return res.status(400).json({ error: checked.message });
  const suffix = user.id.replace(/[^a-zA-Z0-9]/g, "").slice(-18);
  await prisma.$transaction([
    prisma.user.update({ where: { id: user.id }, data: {
      isActive: false, emailVerified: false, email: `deleted-${suffix}@deleted.invalid`,
      username: `deleted_${suffix}`, displayName: "Deleted account", bio: null,
      avatarUrl: null, customStatus: null, passwordHash: await bcrypt.hash(crypto.randomBytes(48).toString("hex"), 12),
      status: "OFFLINE", lastSeenAt: new Date()
    } }),
    prisma.accountActionOtp.deleteMany({ where: { userId: user.id } }),
    prisma.loginOtp.deleteMany({ where: { userId: user.id } }),
    prisma.emailVerificationOtp.deleteMany({ where: { userId: user.id } })
  ]);
  res.json({ success: true, message: "Your account has been deactivated and personal profile fields anonymized. You have been signed out." });
}));

module.exports = router;

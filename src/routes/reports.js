const router = require("express").Router();
const prisma = require("../config/prisma");
const { auth } = require("../middleware/auth");
const asyncHandler = require("../utils/asyncHandler");
router.use(auth);

router.post("/", asyncHandler(async (req, res) => {
  const reason = String(req.body.reason || "").trim();
  const details = String(req.body.details || "").trim();
  const targetUserId = req.body.targetUserId ? String(req.body.targetUserId) : null;
  const messageId = req.body.messageId ? String(req.body.messageId) : null;
  const allowed = ["SPAM", "HARASSMENT", "IMPERSONATION", "INAPPROPRIATE_CONTENT", "SCAM", "OTHER"];
  if (!allowed.includes(reason)) return res.status(400).json({ error: "Choose a valid report reason" });
  if (!targetUserId && !messageId) return res.status(400).json({ error: "A target user or message is required" });
  if (details.length > 2000) return res.status(400).json({ error: "Report details are too long" });
  if (targetUserId && !(await prisma.user.findUnique({ where: { id: targetUserId }, select: { id: true } }))) return res.status(404).json({ error: "Target user not found" });
  if (messageId && !(await prisma.message.findUnique({ where: { id: messageId }, select: { id: true } }))) return res.status(404).json({ error: "Message not found" });
  const report = await prisma.report.create({ data: { authorId: req.user.id, targetUserId, messageId, reason, details: details || null } });
  res.status(201).json({ success: true, report: { id: report.id, status: report.status, createdAt: report.createdAt } });
}));
module.exports = router;

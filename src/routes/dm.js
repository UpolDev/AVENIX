const router = require("express").Router();
const prisma = require("../config/prisma");
const { auth } = require("../middleware/auth");
const asyncHandler = require("../utils/asyncHandler");
router.use(auth);

router.get("/", asyncHandler(async (req, res) => {
  const memberships = await prisma.channelParticipant.findMany({
    where: { userId: req.user.id, channel: { is: { type: { in: ["DM", "GROUP_DM"] } } } },
    include: {
      channel: {
        include: {
          participants: { include: { user: { select: { id: true, username: true, displayName: true, avatarUrl: true, status: true } } } },
          messages: { take: 1, where: { deletedAt: null }, orderBy: { createdAt: "desc" }, select: { id: true, content: true, createdAt: true, authorId: true } }
        }
      }
    },
    orderBy: { joinedAt: "desc" }
  });
  res.json({ conversations: memberships.map(item => ({ ...item.channel, participants: item.channel.participants.map(p => p.user), lastMessage: item.channel.messages[0] || null })) });
}));

router.post("/", asyncHandler(async (req, res) => {
  const ids = Array.isArray(req.body.userIds) ? [...new Set(req.body.userIds.map(String))] : [];
  if (ids.length < 1 || ids.length > 9 || ids.some(id => id.length > 64)) return res.status(400).json({ error: "Provide 1-9 other user IDs" });
  if (ids.includes(req.user.id)) return res.status(400).json({ error: "Do not include your own ID in userIds" });
  const users = await prisma.user.findMany({ where: { id: { in: ids }, isActive: true, emailVerified: true }, select: { id: true } });
  if (users.length !== ids.length) return res.status(404).json({ error: "One or more users were not found or are unavailable" });
  const participantIds = [req.user.id, ...ids].sort();
  const block = await prisma.userBlock.findFirst({ where: { OR: ids.flatMap(id => [
    { blockerId: req.user.id, blockedId: id },
    { blockerId: id, blockedId: req.user.id }
  ]) }, select: { id: true } });
  if (block) return res.status(403).json({ error: "A conversation cannot be created because a participant has blocked another participant." });
  const type = participantIds.length === 2 ? "DM" : "GROUP_DM";

  // Reuse an existing one-to-one conversation to avoid duplicate DM threads.
  if (type === "DM") {
    const mine = await prisma.channelParticipant.findMany({ where: { userId: req.user.id, channel: { is: { type: "DM" } } }, select: { channelId: true } });
    for (const row of mine) {
      const participants = await prisma.channelParticipant.findMany({ where: { channelId: row.channelId }, select: { userId: true } });
      if (participants.length === 2 && participants.every(p => participantIds.includes(p.userId))) {
        const channel = await prisma.channel.findUnique({ where: { id: row.channelId }, include: { participants: { include: { user: { select: { id: true, username: true, displayName: true, avatarUrl: true } } } } } });
        return res.json({ success: true, existing: true, conversation: { ...channel, participants: channel.participants.map(p => p.user) } });
      }
    }
  }

  const channel = await prisma.channel.create({
    data: { name: type === "DM" ? "direct-message" : "group-message", type, participants: { create: participantIds.map(userId => ({ userId })) } },
    include: { participants: { include: { user: { select: { id: true, username: true, displayName: true, avatarUrl: true } } } } }
  });
  res.status(201).json({ success: true, conversation: { ...channel, participants: channel.participants.map(p => p.user) } });
}));

router.get("/:channelId", asyncHandler(async (req, res) => {
  const membership = await prisma.channelParticipant.findUnique({ where: { channelId_userId: { channelId: req.params.channelId, userId: req.user.id } } });
  if (!membership) return res.status(404).json({ error: "Conversation not found" });
  const channel = await prisma.channel.findUnique({ where: { id: req.params.channelId }, include: { participants: { include: { user: { select: { id: true, username: true, displayName: true, avatarUrl: true } } } } } });
  res.json({ conversation: { ...channel, participants: channel.participants.map(p => p.user) } });
}));

router.get("/:channelId/theme", asyncHandler(async (req, res) => {
  const participant = await prisma.channelParticipant.findUnique({ where: { channelId_userId: { channelId: req.params.channelId, userId: req.user.id } }, select: { id: true } });
  if (!participant) return res.status(404).json({ error: "Conversation not found" });
  const theme = await prisma.dmTheme.findUnique({ where: { channelId: req.params.channelId } });
  res.json({ theme: theme || { theme: { mode: "dark", accent: "violet" }, backgroundUrl: null, updatedAt: null } });
}));

router.put("/:channelId/theme", asyncHandler(async (req, res) => {
  const participant = await prisma.channelParticipant.findUnique({ where: { channelId_userId: { channelId: req.params.channelId, userId: req.user.id } }, select: { id: true } });
  if (!participant) return res.status(404).json({ error: "Conversation not found" });
  const channel = await prisma.channel.findFirst({ where: { id: req.params.channelId, type: { in: ["DM", "GROUP_DM"] } }, select: { id: true } });
  if (!channel) return res.status(404).json({ error: "DM conversation not found" });
  const theme = req.body.theme === undefined ? { mode: "dark", accent: "violet" } : req.body.theme;
  if (!theme || typeof theme !== "object" || Array.isArray(theme) || JSON.stringify(theme).length > 4000) return res.status(400).json({ error: "theme must be a JSON object up to 4KB" });
  const backgroundUrl = req.body.backgroundUrl == null ? null : String(req.body.backgroundUrl);
  if (backgroundUrl && (!/^https:\/\//i.test(backgroundUrl) || backgroundUrl.length > 2048)) return res.status(400).json({ error: "backgroundUrl must be a valid HTTPS URL" });
  const saved = await prisma.dmTheme.upsert({
    where: { channelId: channel.id },
    create: { channelId: channel.id, theme, backgroundUrl, changedById: req.user.id },
    update: { theme, backgroundUrl, changedById: req.user.id }
  });
  const payload = { channelId: channel.id, theme: saved.theme, backgroundUrl: saved.backgroundUrl, changedById: saved.changedById, updatedAt: saved.updatedAt };
  req.app.get("io").to(channel.id).emit("dm:theme:updated", payload);
  res.json({ theme: saved });
}));

module.exports = router;

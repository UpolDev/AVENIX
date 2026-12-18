const router = require("express").Router();
const prisma = require("../config/prisma");
const { auth } = require("../middleware/auth");
const asyncHandler = require("../utils/asyncHandler");
const { createLiveKitToken } = require("../services/livekit");

router.use(auth);

router.post("/dm/:channelId/token", asyncHandler(async (req, res) => {
  const channel = await prisma.channel.findFirst({
    where: { id: req.params.channelId, type: { in: ["DM", "GROUP_DM"] }, participants: { some: { userId: req.user.id } } },
    include: { participants: { select: { userId: true } } }
  });
  if (!channel) return res.status(404).json({ error: "DM conversation not found" });
  const otherIds = channel.participants.filter(p => p.userId !== req.user.id).map(p => p.userId);
  const blocked = otherIds.length ? await prisma.userBlock.findFirst({ where: { OR: otherIds.flatMap(userId => [
    { blockerId: req.user.id, blockedId: userId }, { blockerId: userId, blockedId: req.user.id }
  ]) }, select: { id: true } }) : null;
  if (blocked) return res.status(403).json({ error: "This conversation is unavailable" });
  const room = "avenix-dm-" + channel.id;
  const result = createLiveKitToken({ identity: req.user.id, name: req.user.username, room, metadata: { type: "DM", channelId: channel.id, userId: req.user.id } });
  res.json({ callType: "DM", ...result });
}));

router.post("/server/:channelId/token", asyncHandler(async (req, res) => {
  const channel = await prisma.channel.findFirst({
    where: { id: req.params.channelId, type: "VOICE", server: { is: { members: { some: { userId: req.user.id } } } } },
    include: { server: { select: { id: true } } }
  });
  if (!channel) return res.status(404).json({ error: "Voice channel not found or access denied" });
  const member = await prisma.serverMember.findUnique({ where: { serverId_userId: { serverId: channel.serverId, userId: req.user.id } }, select: { mutedAt: true, mutedUntil: true } });
  const serverMuted = Boolean(member?.mutedAt && (!member.mutedUntil || member.mutedUntil > new Date()));
  const room = "avenix-server-" + channel.id;
  const result = createLiveKitToken({ identity: req.user.id, name: req.user.username, room, canPublish: !serverMuted, metadata: { type: "SERVER", serverId: channel.serverId, channelId: channel.id, userId: req.user.id, serverMuted } });
  res.json({ callType: "SERVER", serverMuted, ...result });
}));

module.exports = router;

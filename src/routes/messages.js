const router = require("express").Router();
const prisma = require("../config/prisma");
const { auth } = require("../middleware/auth");
const asyncHandler = require("../utils/asyncHandler");
router.use(auth);

async function canAccessChannel(channelId, userId) {
  const channel = await prisma.channel.findUnique({
    where: { id: channelId },
    include: { server: { include: { members: { where: { userId }, select: { id: true } } } }, participants: { where: { userId }, select: { id: true } } }
  });
  if (!channel) return false;
  if (channel.type === "DM" || channel.type === "GROUP_DM") {
    if (!channel.participants.length) return false;
    const otherIds = await prisma.channelParticipant.findMany({ where: { channelId, userId: { not: userId } }, select: { userId: true } });
    if (otherIds.length) {
      const blocked = await prisma.userBlock.findFirst({ where: { OR: otherIds.flatMap(row => [
        { blockerId: userId, blockedId: row.userId },
        { blockerId: row.userId, blockedId: userId }
      ]) }, select: { id: true } });
      if (blocked) return false;
    }
    return true;
  }
  return !!channel.server && channel.server.members.length > 0;
}

router.get("/:channelId", asyncHandler(async (req, res) => {
  if (!(await canAccessChannel(req.params.channelId, req.user.id))) return res.status(403).json({ error: "Channel access denied" });
  const take = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
  const cursor = req.query.before;
  const messages = await prisma.message.findMany({
    where: { channelId: req.params.channelId, deletedAt: null },
    take,
    ...(cursor ? { cursor: { id: String(cursor) }, skip: 1 } : {}),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    include: { author: { select: { id: true, username: true, displayName: true, avatarUrl: true } }, bot: { select: { id: true, name: true, username: true, avatarUrl: true, bannerUrl: true } }, replyTo: { select: { id: true, content: true, authorId: true, createdAt: true, deletedAt: true } }, reactions: { select: { emoji: true, userId: true } }, botReactions: { select: { emoji: true, botId: true } } }
  });
  res.json({ messages: messages.reverse(), nextCursor: messages.length ? messages[0].id : null });
}));

router.post("/:channelId", asyncHandler(async (req, res) => {
  if (!(await canAccessChannel(req.params.channelId, req.user.id))) return res.status(403).json({ error: "Channel access denied" });
  const channel = await prisma.channel.findUnique({ where: { id: req.params.channelId }, select: { id: true, type: true, serverId: true, slowmodeSeconds: true } });
  if (!channel || channel.type === "VOICE") return res.status(400).json({ error: "Text messages cannot be sent to a voice channel" });
  if (channel.serverId) {
    const membership = await prisma.serverMember.findUnique({ where: { serverId_userId: { serverId: channel.serverId, userId: req.user.id } } });
    if (membership?.mutedAt && (!membership.mutedUntil || membership.mutedUntil > new Date())) return res.status(403).json({ error: "You are muted in this server", mutedUntil: membership.mutedUntil });
    if (membership?.mutedAt && membership.mutedUntil && membership.mutedUntil <= new Date()) await prisma.serverMember.update({ where: { id: membership.id }, data: { mutedAt: null, mutedUntil: null, muteReason: null } });
    if (channel.slowmodeSeconds > 0) {
      const lastMessage = await prisma.message.findFirst({ where: { channelId: channel.id, authorId: req.user.id, deletedAt: null }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
      if (lastMessage) {
        const remaining = Math.ceil((lastMessage.createdAt.getTime() + channel.slowmodeSeconds * 1000 - Date.now()) / 1000);
        if (remaining > 0) return res.status(429).json({ error: "Channel slowmode is active", retryAfterSeconds: remaining });
      }
    }
  }
  const content = String(req.body.content || "").trim();
  const mediaUrl = req.body.mediaUrl == null ? null : String(req.body.mediaUrl);
  const mediaType = req.body.mediaType == null ? null : String(req.body.mediaType);
  const mediaDurationMs = req.body.mediaDurationMs == null ? null : Number(req.body.mediaDurationMs);
  if ((!content && !mediaUrl) || content.length > 10000) return res.status(400).json({ error: "Message must be 1-10000 characters" });
  const replyToId = req.body.replyToId == null ? null : String(req.body.replyToId);
  if (replyToId) {
    const parent = await prisma.message.findFirst({ where: { id: replyToId, channelId: channel.id, deletedAt: null }, select: { id: true } });
    if (!parent) return res.status(400).json({ error: "Reply target must be an existing message in this channel" });
  }
  const clientNonce = req.body.clientNonce == null ? null : String(req.body.clientNonce).slice(0, 100);
  if (clientNonce) {
    const previous = await prisma.message.findFirst({ where: { channelId: channel.id, authorId: req.user.id, clientNonce }, include: { author: { select: { id: true, username: true, displayName: true, avatarUrl: true } }, bot: { select: { id: true, name: true, username: true, avatarUrl: true, bannerUrl: true } }, replyTo: true, reactions: true } });
    if (previous) return res.json({ message: previous, duplicate: true });
  }
  let message;
  try {
    message = await prisma.message.create({
    data: { content: content || (mediaType === "AUDIO" ? "Voice message" : "Attachment"), mediaUrl, mediaType, mediaDurationMs: Number.isFinite(mediaDurationMs) ? mediaDurationMs : null, channelId: req.params.channelId, authorId: req.user.id, replyToId, clientNonce },
    include: { author: { select: { id: true, username: true, displayName: true, avatarUrl: true } }, bot: { select: { id: true, name: true, username: true, avatarUrl: true, bannerUrl: true } }, replyTo: { select: { id: true, content: true, authorId: true, createdAt: true } }, reactions: true }
    });
  } catch (error) {
    if (error.code !== "P2002" || !clientNonce) throw error;
    message = await prisma.message.findFirst({ where: { channelId: channel.id, authorId: req.user.id, clientNonce }, include: { author: { select: { id: true, username: true, displayName: true, avatarUrl: true } }, replyTo: true, reactions: true } });
    return res.json({ message, duplicate: true });
  }
  req.app.get("io").to(req.params.channelId).emit("message:new", message);
  req.app.get("botIo").to("server:" + (channel.serverId || "")).emit("message:new", { ...message, channelId: channel.id });
  res.status(201).json({ message, acknowledgedAt: new Date().toISOString() });
}));

router.patch("/:messageId", asyncHandler(async (req, res) => {
  const message = await prisma.message.findUnique({ where: { id: req.params.messageId } });
  if (!message || message.authorId !== req.user.id || message.botId || message.deletedAt || !(await canAccessChannel(message.channelId, req.user.id))) return res.status(404).json({ error: "Message not found" });
  if (message.botId) return res.status(403).json({ error: "Bot messages must be edited by their bot token" });
  const content = req.body.content === undefined ? message.content : String(req.body.content || "").trim();
  const mediaUrl = req.body.mediaUrl === undefined ? message.mediaUrl : (req.body.mediaUrl == null ? null : String(req.body.mediaUrl));
  const mediaType = req.body.mediaType === undefined ? message.mediaType : (req.body.mediaType == null ? null : String(req.body.mediaType));
  const mediaDurationMs = req.body.mediaDurationMs === undefined ? message.mediaDurationMs : (req.body.mediaDurationMs == null ? null : Number(req.body.mediaDurationMs));
  let attachments = message.attachments;
  if (req.body.attachments !== undefined) {
    if (!Array.isArray(req.body.attachments) || req.body.attachments.length > 10) return res.status(400).json({ error: "attachments must be an array with up to 10 items" });
    if (req.body.attachments.some(item => !item || typeof item.url !== "string" || !/^https:\/\//i.test(item.url) || item.url.length > 2048)) return res.status(400).json({ error: "Each attachment requires a valid HTTPS URL" });
    attachments = req.body.attachments;
  }
  if ((!content && !mediaUrl && (!Array.isArray(attachments) || attachments.length === 0)) || content.length > 10000) return res.status(400).json({ error: "Invalid message content" });
  const updated = await prisma.message.update({ where: { id: message.id }, data: { content, mediaUrl, mediaType, mediaDurationMs: Number.isFinite(mediaDurationMs) ? mediaDurationMs : null, attachments, editedAt: new Date() } });
  req.app.get("io").to(message.channelId).emit("message:updated", updated);
  const parentChannel = await prisma.channel.findUnique({ where: { id: message.channelId }, select: { serverId: true } });
  if (parentChannel?.serverId) req.app.get("botIo").to("server:" + parentChannel.serverId).emit("message:updated", updated);
  res.json({ message: updated });
}));

router.delete("/:messageId", asyncHandler(async (req, res) => {
  const message = await prisma.message.findUnique({ where: { id: req.params.messageId } });
  if (!message || message.deletedAt || !(await canAccessChannel(message.channelId, req.user.id))) return res.status(404).json({ error: "Message not found" });
  let canUnsend = message.authorId === req.user.id && !message.botId;
  if (!canUnsend) {
    const channel = await prisma.channel.findUnique({ where: { id: message.channelId }, include: { server: { select: { ownerId: true } } } });
    canUnsend = channel?.server?.ownerId === req.user.id;
  }
  if (!canUnsend) return res.status(403).json({ error: "You can only unsend your own messages" });
  const updated = await prisma.message.update({ where: { id: message.id }, data: { deletedAt: new Date(), content: "[deleted]" } });
  req.app.get("io").to(message.channelId).emit("message:deleted", { id: updated.id, channelId: updated.channelId });
  const parentChannel = await prisma.channel.findUnique({ where: { id: message.channelId }, select: { serverId: true } });
  if (parentChannel?.serverId) req.app.get("botIo").to("server:" + parentChannel.serverId).emit("message:deleted", { id: updated.id, channelId: updated.channelId });
  res.json({ success: true });
}));


// Toggle a reaction. Each user can add one instance of an emoji per message.
router.post("/:messageId/reactions", asyncHandler(async (req, res) => {
  const emoji = String(req.body.emoji || "").trim();
  if (!emoji || emoji.length > 32) return res.status(400).json({ error: "Emoji must be 1-32 characters" });
  const message = await prisma.message.findUnique({ where: { id: req.params.messageId }, select: { id: true, channelId: true, deletedAt: true } });
  if (!message || message.deletedAt || !(await canAccessChannel(message.channelId, req.user.id))) return res.status(404).json({ error: "Message not found" });
  const existing = await prisma.messageReaction.findUnique({ where: { messageId_userId_emoji: { messageId: message.id, userId: req.user.id, emoji } } });
  if (existing) await prisma.messageReaction.delete({ where: { id: existing.id } });
  else await prisma.messageReaction.create({ data: { messageId: message.id, userId: req.user.id, emoji } });
  const [userReactions, botReactions] = await Promise.all([
    prisma.messageReaction.findMany({ where: { messageId: message.id }, select: { emoji: true, userId: true } }),
    prisma.botReaction.findMany({ where: { messageId: message.id }, select: { emoji: true, botId: true } })
  ]);
  const reactions = [...userReactions, ...botReactions];
  req.app.get("io").to(message.channelId).emit("message:reactions", { messageId: message.id, reactions });
  res.json({ success: true, added: !existing, reactions });
}));

router.delete("/:messageId/reactions/:emoji", asyncHandler(async (req, res) => {
  const emoji = String(req.params.emoji || "").trim();
  const message = await prisma.message.findUnique({ where: { id: req.params.messageId }, select: { id: true, channelId: true, deletedAt: true } });
  if (!message || message.deletedAt || !(await canAccessChannel(message.channelId, req.user.id))) return res.status(404).json({ error: "Message not found" });
  await prisma.messageReaction.deleteMany({ where: { messageId: message.id, userId: req.user.id, emoji } });
  const [userReactions, botReactions] = await Promise.all([
    prisma.messageReaction.findMany({ where: { messageId: message.id }, select: { emoji: true, userId: true } }),
    prisma.botReaction.findMany({ where: { messageId: message.id }, select: { emoji: true, botId: true } })
  ]);
  const reactions = [...userReactions, ...botReactions];
  req.app.get("io").to(message.channelId).emit("message:reactions", { messageId: message.id, reactions });
  res.json({ success: true, reactions });
}));

// Bump moves a message to the top of the channel's highlighted/bumped feed.
// A user may bump a given message once; this is separate from pinning.
router.post("/:messageId/bump", asyncHandler(async (req, res) => {
  const message = await prisma.message.findUnique({ where: { id: req.params.messageId }, include: { channel: { select: { id: true, type: true, serverId: true } } } });
  if (!message || message.deletedAt || !message.channel.serverId || !(await canAccessChannel(message.channelId, req.user.id))) return res.status(404).json({ error: "Message not found" });
  try {
    await prisma.messageBump.create({ data: { messageId: message.id, userId: req.user.id } });
  } catch (error) {
    if (error.code === "P2002") return res.status(409).json({ error: "You have already bumped this message" });
    throw error;
  }
  const [humanBumps, botBumps, updated] = await Promise.all([
    prisma.messageBump.count({ where: { messageId: message.id } }),
    prisma.botBump.count({ where: { messageId: message.id } }),
    prisma.message.update({ where: { id: message.id }, data: { bumpedAt: new Date(), bumpCount: { increment: 1 } } })
  ]);
  const bumpCount = humanBumps + botBumps;
  req.app.get("io").to(message.channelId).emit("message:bumped", { messageId: message.id, channelId: message.channelId, bumpCount, bumpedAt: updated.bumpedAt, userId: req.user.id });
  res.json({ success: true, bumpCount, bumpedAt: updated.bumpedAt });
}));

router.get("/:channelId/bumped", asyncHandler(async (req, res) => {
  if (!(await canAccessChannel(req.params.channelId, req.user.id))) return res.status(403).json({ error: "Channel access denied" });
  const messages = await prisma.message.findMany({ where: { channelId: req.params.channelId, deletedAt: null, bumpedAt: { not: null } }, orderBy: { bumpedAt: "desc" }, take: 50, include: { author: { select: { id: true, username: true, displayName: true, avatarUrl: true } }, _count: { select: { bumps: true, botBumps: true } } } });
  res.json({ messages: messages.map(message => ({ ...message, bumpCount: message._count.bumps + message._count.botBumps })) });
}));

router.get("/:channelId/pinned", asyncHandler(async (req, res) => {
  if (!(await canAccessChannel(req.params.channelId, req.user.id))) return res.status(403).json({ error: "Channel access denied" });
  const messages = await prisma.message.findMany({
    where: { channelId: req.params.channelId, pinnedAt: { not: null }, deletedAt: null },
    orderBy: { pinnedAt: "desc" }, take: 100,
    include: { author: { select: { id: true, username: true, displayName: true, avatarUrl: true } } }
  });
  res.json({ messages });
}));

router.post("/:messageId/pin", asyncHandler(async (req, res) => {
  const message = await prisma.message.findUnique({ where: { id: req.params.messageId }, include: { channel: { include: { server: true } } } });
  if (!message || message.deletedAt || !message.channel.server || !(await canAccessChannel(message.channelId, req.user.id))) return res.status(404).json({ error: "Message not found" });
  if (message.channel.server.ownerId !== req.user.id) return res.status(403).json({ error: "Only the server owner can pin messages in this version" });
  const updated = await prisma.message.update({ where: { id: message.id }, data: { pinnedAt: new Date(), pinnedById: req.user.id } });
  req.app.get("io").to(message.channelId).emit("message:pinned", { messageId: updated.id, pinnedAt: updated.pinnedAt });
  res.json({ success: true, message: updated });
}));

router.delete("/:messageId/pin", asyncHandler(async (req, res) => {
  const message = await prisma.message.findUnique({ where: { id: req.params.messageId }, include: { channel: { include: { server: true } } } });
  if (!message || !message.channel.server || message.channel.server.ownerId !== req.user.id) return res.status(404).json({ error: "Pinned message not found" });
  const updated = await prisma.message.update({ where: { id: message.id }, data: { pinnedAt: null, pinnedById: null } });
  req.app.get("io").to(message.channelId).emit("message:unpinned", { messageId: updated.id });
  res.json({ success: true });
}));


router.post("/:channelId/read", asyncHandler(async (req, res) => {
  if (!(await canAccessChannel(req.params.channelId, req.user.id))) return res.status(403).json({ error: "Channel access denied" });
  const state = await prisma.channelReadState.upsert({
    where: { channelId_userId: { channelId: req.params.channelId, userId: req.user.id } },
    create: { channelId: req.params.channelId, userId: req.user.id, lastReadAt: new Date() },
    update: { lastReadAt: new Date() }
  });
  req.app.get("io").to(req.params.channelId).emit("channel:read", { channelId: req.params.channelId, userId: req.user.id, lastReadAt: state.lastReadAt });
  res.json({ success: true, lastReadAt: state.lastReadAt });
}));

router.get("/:channelId/read-states", asyncHandler(async (req, res) => {
  if (!(await canAccessChannel(req.params.channelId, req.user.id))) return res.status(403).json({ error: "Channel access denied" });
  const [states, botStates] = await Promise.all([
    prisma.channelReadState.findMany({
      where: { channelId: req.params.channelId },
      include: { user: { select: { id: true, username: true, displayName: true, avatarUrl: true } } },
      orderBy: { lastReadAt: "desc" }
    }),
    prisma.botChannelReadState.findMany({
      where: { channelId: req.params.channelId },
      include: { bot: { select: { id: true, name: true, username: true, avatarUrl: true } } },
      orderBy: { lastReadAt: "desc" }
    })
  ]);
  res.json({ readStates: states.map(state => ({ type: "USER", user: state.user, lastReadAt: state.lastReadAt })).concat(botStates.map(state => ({ type: "BOT", bot: state.bot, lastReadAt: state.lastReadAt }))) });
}));

module.exports = router;

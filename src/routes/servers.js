const router = require("express").Router();
const crypto = require("crypto");
const prisma = require("../config/prisma");
const { auth } = require("../middleware/auth");
const asyncHandler = require("../utils/asyncHandler");
router.use(auth);

const channelTypes = new Set(["TEXT", "VOICE"]);
const memberSelect = { id: true, username: true, displayName: true, avatarUrl: true, status: true };

async function getMembership(serverId, userId) {
  return prisma.serverMember.findUnique({ where: { serverId_userId: { serverId, userId } }, include: { server: true } });
}
async function requireOwner(serverId, userId, res) {
  const membership = await getMembership(serverId, userId);
  if (!membership) { res.status(404).json({ error: "Server not found" }); return null; }
  if (membership.server.ownerId !== userId) { res.status(403).json({ error: "Only the server owner can do this" }); return null; }
  return membership;
}

// Create a server with default text and voice channels.
router.post("/", asyncHandler(async (req, res) => {
  const name = String(req.body.name || "").trim();
  const description = req.body.description == null ? null : String(req.body.description).trim();
  if (name.length < 2 || name.length > 80) return res.status(400).json({ error: "Server name must be 2-80 characters" });
  if (description && description.length > 1000) return res.status(400).json({ error: "Description is too long" });
  const server = await prisma.server.create({
    data: {
      name, description, ownerId: req.user.id,
      members: { create: { userId: req.user.id } },
      channels: { create: [
        { name: "general", type: "TEXT", position: 0 },
        { name: "General Voice", type: "VOICE", position: 1 }
      ] }
    }, include: { channels: { orderBy: { position: "asc" } }, _count: { select: { members: true } } }
  });
  res.status(201).json({ server });
}));

router.get("/", asyncHandler(async (req, res) => {
  const memberships = await prisma.serverMember.findMany({
    where: { userId: req.user.id },
    include: { server: { include: { channels: { orderBy: { position: "asc" } }, _count: { select: { members: true } } } } },
    orderBy: { joinedAt: "desc" }
  });
  res.json({ servers: memberships.map(m => ({ ...m.server, myMembership: { joinedAt: m.joinedAt, mutedAt: m.mutedAt, mutedUntil: m.mutedUntil } })) });
}));

router.get("/:id", asyncHandler(async (req, res) => {
  const membership = await getMembership(req.params.id, req.user.id);
  if (!membership) return res.status(404).json({ error: "Server not found" });
  const [channels, members] = await Promise.all([
    prisma.channel.findMany({ where: { serverId: req.params.id }, orderBy: [{ position: "asc" }, { createdAt: "asc" }] }),
    prisma.serverMember.count({ where: { serverId: req.params.id } })
  ]);
  res.json({ server: membership.server, channels, memberCount: members, myMembership: { joinedAt: membership.joinedAt, mutedAt: membership.mutedAt, mutedUntil: membership.mutedUntil } });
}));

router.patch("/:id", asyncHandler(async (req, res) => {
  if (!(await requireOwner(req.params.id, req.user.id, res))) return;
  const data = {};
  for (const key of ["name", "description", "iconUrl", "bannerUrl"]) {
    if (req.body[key] !== undefined) data[key] = req.body[key] === null ? null : String(req.body[key]).trim();
  }
  if (data.name !== undefined && (data.name.length < 2 || data.name.length > 80)) return res.status(400).json({ error: "Server name must be 2-80 characters" });
  if (data.description && data.description.length > 1000) return res.status(400).json({ error: "Description is too long" });
  for (const key of ["iconUrl", "bannerUrl"]) if (data[key] && (!/^https:\/\//i.test(data[key]) || data[key].length > 2048)) return res.status(400).json({ error: `${key} must be an HTTPS URL` });
  const server = await prisma.server.update({ where: { id: req.params.id }, data });
  req.app.get("io").to(`server:${server.id}`).emit("server:updated", { server });
  res.json({ server });
}));

router.delete("/:id", asyncHandler(async (req, res) => {
  if (!(await requireOwner(req.params.id, req.user.id, res))) return;
  const channels = await prisma.channel.findMany({ where: { serverId: req.params.id }, select: { id: true } });
  await prisma.server.delete({ where: { id: req.params.id } });
  const io = req.app.get("io");
  io.to(`server:${req.params.id}`).emit("server:deleted", { serverId: req.params.id });
  io.in(`server:${req.params.id}`).socketsLeave(`server:${req.params.id}`);
  for (const channel of channels) io.in(`server:${req.params.id}`).socketsLeave(channel.id);
  res.json({ success: true });
}));

router.post("/:id/join", asyncHandler(async (req, res) => {
  const server = await prisma.server.findUnique({ where: { id: req.params.id } });
  if (!server) return res.status(404).json({ error: "Server not found" });
  await prisma.serverMember.upsert({ where: { serverId_userId: { serverId: server.id, userId: req.user.id } }, create: { serverId: server.id, userId: req.user.id }, update: {} });
  req.app.get("io").to(`server:${server.id}`).emit("server:member-joined", { serverId: server.id, userId: req.user.id });
  res.json({ success: true, server: { id: server.id, name: server.name } });
}));

router.post("/:id/leave", asyncHandler(async (req, res) => {
  const membership = await getMembership(req.params.id, req.user.id);
  if (!membership) return res.status(404).json({ error: "Server membership not found" });
  if (membership.server.ownerId === req.user.id) return res.status(400).json({ error: "Server owner must transfer ownership or delete the server before leaving" });
  await prisma.serverMember.delete({ where: { serverId_userId: { serverId: req.params.id, userId: req.user.id } } });
  const io = req.app.get("io");
  io.to(`server:${req.params.id}`).emit("server:member-left", { serverId: req.params.id, userId: req.user.id });
  io.in(`user:${req.user.id}`).socketsLeave(`server:${req.params.id}`);
  const channels = await prisma.channel.findMany({ where: { serverId: req.params.id }, select: { id: true } });
  for (const channel of channels) io.in(`user:${req.user.id}`).socketsLeave(channel.id);
  res.json({ success: true });
}));

// Create TEXT or VOICE channels. Owner-only for this MVP.
router.post("/:id/channels", asyncHandler(async (req, res) => {
  if (!(await requireOwner(req.params.id, req.user.id, res))) return;
  const name = String(req.body.name || "").trim();
  const type = String(req.body.type || "TEXT").toUpperCase();
  const topic = req.body.topic == null ? null : String(req.body.topic).trim();
  const slowmodeSeconds = Number(req.body.slowmodeSeconds || 0);
  const position = Number.isInteger(Number(req.body.position)) ? Number(req.body.position) : 0;
  if (name.length < 1 || name.length > 80) return res.status(400).json({ error: "Channel name must be 1-80 characters" });
  if (!channelTypes.has(type)) return res.status(400).json({ error: "Channel type must be TEXT or VOICE" });
  if (topic && topic.length > 240) return res.status(400).json({ error: "Topic must be 240 characters or less" });
  if (!Number.isInteger(slowmodeSeconds) || slowmodeSeconds < 0 || slowmodeSeconds > 21600) return res.status(400).json({ error: "slowmodeSeconds must be 0-21600" });
  if (type === "VOICE" && slowmodeSeconds) return res.status(400).json({ error: "Voice channels do not support text slowmode" });
  const channel = await prisma.channel.create({ data: { name, type, topic, position, slowmodeSeconds, serverId: req.params.id } });
  req.app.get("io").to(`server:${req.params.id}`).emit("channel:created", { channel });
  res.status(201).json({ channel });
}));

router.patch("/:id/channels/:channelId", asyncHandler(async (req, res) => {
  if (!(await requireOwner(req.params.id, req.user.id, res))) return;
  const channel = await prisma.channel.findFirst({ where: { id: req.params.channelId, serverId: req.params.id } });
  if (!channel) return res.status(404).json({ error: "Channel not found" });
  const data = {};
  if (req.body.name !== undefined) data.name = String(req.body.name).trim();
  if (req.body.topic !== undefined) data.topic = req.body.topic === null ? null : String(req.body.topic).trim();
  if (req.body.position !== undefined) data.position = Number(req.body.position);
  if (req.body.slowmodeSeconds !== undefined) data.slowmodeSeconds = Number(req.body.slowmodeSeconds);
  if (data.name !== undefined && (!data.name || data.name.length > 80)) return res.status(400).json({ error: "Invalid channel name" });
  if (data.topic && data.topic.length > 240) return res.status(400).json({ error: "Topic too long" });
  if (data.position !== undefined && !Number.isInteger(data.position)) return res.status(400).json({ error: "Position must be an integer" });
  if (data.slowmodeSeconds !== undefined && (!Number.isInteger(data.slowmodeSeconds) || data.slowmodeSeconds < 0 || data.slowmodeSeconds > 21600 || channel.type === "VOICE" && data.slowmodeSeconds !== 0)) return res.status(400).json({ error: "Invalid slowmode value" });
  const updated = await prisma.channel.update({ where: { id: channel.id }, data });
  req.app.get("io").to(`server:${req.params.id}`).emit("channel:updated", { channel: updated });
  res.json({ channel: updated });
}));

router.delete("/:id/channels/:channelId", asyncHandler(async (req, res) => {
  if (!(await requireOwner(req.params.id, req.user.id, res))) return;
  const channel = await prisma.channel.findFirst({ where: { id: req.params.channelId, serverId: req.params.id } });
  if (!channel) return res.status(404).json({ error: "Channel not found" });
  await prisma.channel.delete({ where: { id: channel.id } });
  const io = req.app.get("io");
  io.to(`server:${req.params.id}`).emit("channel:deleted", { channelId: channel.id, serverId: req.params.id });
  io.in(channel.id).socketsLeave(channel.id);
  res.json({ success: true });
}));

// Server owner can mute/unmute a member. durationMinutes=null means indefinite.
router.post("/:id/members/:userId/mute", asyncHandler(async (req, res) => {
  if (!(await requireOwner(req.params.id, req.user.id, res))) return;
  if (req.params.userId === req.user.id) return res.status(400).json({ error: "You cannot mute yourself" });
  const target = await prisma.serverMember.findUnique({ where: { serverId_userId: { serverId: req.params.id, userId: req.params.userId } } });
  if (!target) return res.status(404).json({ error: "Server member not found" });
  const duration = req.body.durationMinutes == null ? null : Number(req.body.durationMinutes);
  if (duration !== null && (!Number.isInteger(duration) || duration < 1 || duration > 43200)) return res.status(400).json({ error: "durationMinutes must be 1-43200 or omitted for indefinite mute" });
  const reason = req.body.reason == null ? null : String(req.body.reason).slice(0, 240);
  const now = new Date();
  const updated = await prisma.serverMember.update({ where: { id: target.id }, data: { mutedAt: now, mutedUntil: duration ? new Date(now.getTime() + duration * 60000) : null, muteReason: reason } });
  const io = req.app.get("io");
  const muteEvent = { serverId: req.params.id, userId: req.params.userId, mutedAt: updated.mutedAt, mutedUntil: updated.mutedUntil };
  io.to(`server:${req.params.id}`).emit("server:member-muted", muteEvent);
  io.to(`user:${req.params.userId}`).emit("server:member-muted", muteEvent);
  res.json({ success: true, mutedAt: updated.mutedAt, mutedUntil: updated.mutedUntil });
}));

router.delete("/:id/members/:userId/mute", asyncHandler(async (req, res) => {
  if (!(await requireOwner(req.params.id, req.user.id, res))) return;
  const target = await prisma.serverMember.findUnique({ where: { serverId_userId: { serverId: req.params.id, userId: req.params.userId } } });
  if (!target) return res.status(404).json({ error: "Server member not found" });
  await prisma.serverMember.update({ where: { id: target.id }, data: { mutedAt: null, mutedUntil: null, muteReason: null } });
  const unmuteEvent = { serverId: req.params.id, userId: req.params.userId };
  req.app.get("io").to(`server:${req.params.id}`).emit("server:member-unmuted", unmuteEvent);
  req.app.get("io").to(`user:${req.params.userId}`).emit("server:member-unmuted", unmuteEvent);
  res.json({ success: true });
}));

router.post("/:id/invites", asyncHandler(async (req, res) => {
  const member = await getMembership(req.params.id, req.user.id);
  if (!member) return res.status(404).json({ error: "Server not found" });
  const maxUses = req.body.maxUses == null ? null : Number(req.body.maxUses);
  const expiresInHours = req.body.expiresInHours == null ? null : Number(req.body.expiresInHours);
  if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 1000)) return res.status(400).json({ error: "maxUses must be 1-1000" });
  if (expiresInHours !== null && (!Number.isInteger(expiresInHours) || expiresInHours < 1 || expiresInHours > 720)) return res.status(400).json({ error: "expiresInHours must be 1-720" });
  const invite = await prisma.serverInvite.create({ data: { code: crypto.randomBytes(9).toString("base64url"), serverId: req.params.id, creatorId: req.user.id, maxUses, expiresAt: expiresInHours ? new Date(Date.now() + expiresInHours * 3600000) : null }, include: { server: { select: { id: true, name: true } } } });
  res.status(201).json({ invite });
}));

router.post("/invite/:code/join", asyncHandler(async (req, res) => {
  const invite = await prisma.serverInvite.findUnique({ where: { code: req.params.code }, include: { server: true } });
  if (!invite || (invite.expiresAt && invite.expiresAt <= new Date()) || (invite.maxUses && invite.uses >= invite.maxUses)) return res.status(404).json({ error: "Invite is invalid or expired" });
  await prisma.$transaction(async tx => {
    await tx.serverMember.upsert({ where: { serverId_userId: { serverId: invite.serverId, userId: req.user.id } }, create: { serverId: invite.serverId, userId: req.user.id }, update: {} });
    await tx.serverInvite.update({ where: { id: invite.id }, data: { uses: { increment: 1 } } });
  });
  req.app.get("io").to(`server:${invite.serverId}`).emit("server:member-joined", { serverId: invite.serverId, userId: req.user.id });
  res.json({ success: true, server: { id: invite.server.id, name: invite.server.name } });
}));

router.get("/:id/members", asyncHandler(async (req, res) => {
  const membership = await getMembership(req.params.id, req.user.id);
  if (!membership) return res.status(403).json({ error: "Server membership required" });
  const members = await prisma.serverMember.findMany({ where: { serverId: req.params.id }, take: 100, orderBy: { joinedAt: "asc" }, include: { user: { select: memberSelect } } });
  res.json({ members: members.map(x => ({ joinedAt: x.joinedAt, mutedAt: x.mutedAt, mutedUntil: x.mutedUntil, user: x.user })) });
}));

module.exports = router;

const router = require("express").Router();
const crypto = require("crypto");
const prisma = require("../config/prisma");
const { auth } = require("../middleware/auth");
const { botAuth } = require("../middleware/botAuth");
const asyncHandler = require("../utils/asyncHandler");
const { createLiveKitToken } = require("../services/livekit");
router.use((req, res, next) => req.path.startsWith("/v1") ? next() : auth(req, res, next));
const allowedPermissions = new Set(["VIEW_SERVER", "VIEW_CHANNELS", "VIEW_MEMBERS", "READ_MESSAGES", "SEND_MESSAGES", "MANAGE_MESSAGES", "MANAGE_CHANNELS", "MODERATE_MEMBERS", "REACT_MESSAGES", "JOIN_VOICE", "STREAM", "CREATE_SERVER", "ADD_MEMBERS", "KICK_MEMBERS", "BUMP_MESSAGES"]);

function makeToken() {
  const secret = crypto.randomBytes(36).toString("hex");
  const value = "avenix_bot-token--" + secret;
  return { value, hash: crypto.createHash("sha256").update(value).digest("hex"), prefix: value.slice(0, 32) };
}
function safeBot(bot) {
  return { id: bot.id, name: bot.name, username: bot.username, description: bot.description, avatarUrl: bot.avatarUrl, bannerUrl: bot.bannerUrl, isActive: bot.isActive, createdAt: bot.createdAt };
}
async function ownerBot(botId, ownerId) {
  return prisma.bot.findFirst({ where: { id: botId, ownerId } });
}


// Authenticated owner-facing bot developer guide.
router.get("/developer-docs", (_req, res) => res.json({
  title: "AVENIX Bot API",
  version: "1.0",
  baseUrl: "/api/bots/v1",
  authentication: "Authorization: Bot avenix_bot-token--YOUR_TOKEN",
  identity: "Bot identity is derived from the token. Use serverId, channelId and target userId as resource identifiers; never submit a user UID as bot identity.",
  permissions: [...allowedPermissions],
  lifecycle: ["Create bot with POST /api/bots", "Copy the one-time token", "Create install link with POST /api/bots/:botId/install-link", "Open the deepLink in the AVENIX app and choose one of your owned servers", "Connect Socket.IO namespace /bot using auth.token", "Use REST endpoints under /api/bots/v1"],
  endpoints: {
    identity: ["GET /me", "GET /servers", "GET /servers/:serverId", "GET /servers/:serverId/channels", "GET /servers/:serverId/members"],
    messaging: ["GET /servers/:serverId/channels/:channelId/messages", "POST /servers/:serverId/channels/:channelId/messages", "PATCH /servers/:serverId/channels/:channelId/messages/:messageId (edit own bot message)", "DELETE /servers/:serverId/channels/:channelId/messages/:messageId (unsend own or moderate with MANAGE_MESSAGES)", "POST /servers/:serverId/channels/:channelId/messages/:messageId/reply", "POST /servers/:serverId/channels/:channelId/messages/:messageId/bump", "GET /servers/:serverId/channels/:channelId/bumped", "POST/DELETE /servers/:serverId/channels/:channelId/messages/:messageId/pin", "POST /servers/:serverId/channels/:channelId/read"],
    reactions: ["POST /servers/:serverId/channels/:channelId/messages/:messageId/reactions {emoji}", "DELETE /servers/:serverId/channels/:channelId/messages/:messageId/reactions/:emoji"],
    attachments: "Send up to 10 HTTPS attachment metadata objects with url, name, mimeType, type and sizeBytes. Upload binary files through the authenticated media upload flow first; arbitrary file extensions are supported by stored MIME metadata, subject to server upload limits.",
    channels: ["POST /servers/:serverId/channels", "PATCH /servers/:serverId/channels/:channelId", "DELETE /servers/:serverId/channels/:channelId"],
    moderation: ["POST /servers/:serverId/members/:userId/mute", "POST /servers/:serverId/members/:userId", "DELETE /servers/:serverId/members/:userId", "DELETE /servers/:serverId/channels/:channelId/messages/:messageId"],
    serverManagement: ["POST /servers (requires CREATE_SERVER; creates server for bot owner)", "POST /servers/:serverId/members/:userId (requires ADD_MEMBERS)", "DELETE /servers/:serverId/members/:userId (requires KICK_MEMBERS)"],
    socket: "Connect to Socket.IO namespace /bot with auth.token. Emit typing:start and typing:stop with {serverId,channelId} when SEND_MESSAGES is granted; listen for typing events from users and other installed bots.  Listen for bot:ready and bot:ping/bot:pong. For voice signaling, emit voice:join {serverId,channelId}, voice:signal {serverId,channelId,targetSocketId,signal}, voice:leave {serverId,channelId}. For stream signaling emit stream:start {serverId,channelId}, stream:signal {serverId,channelId,targetSocketId,signal}, stream:stop {serverId,channelId}. These are signaling events only; actual audio/video needs a WebRTC client and TURN/SFU media infrastructure."
  },
  examples: {
    sendMessage: "curl -X POST BASE_URL/servers/SERVER_ID/channels/CHANNEL_ID/messages -H 'Authorization: Bot avenix_bot-token--TOKEN' -H 'Content-Type: application/json' -d '{\"content\":\"Hello from AVENIX bot\",\"attachments\":[{\"url\":\"https://cdn.example.com/file.webp\",\"name\":\"file.webp\",\"mimeType\":\"image/webp\",\"type\":\"image\"}]}'",
    reply: "curl -X POST BASE_URL/servers/SERVER_ID/channels/CHANNEL_ID/messages/MESSAGE_ID/reply -H 'Authorization: Bot avenix_bot-token--TOKEN' -H 'Content-Type: application/json' -d '{\"content\":\"This is a reply\"}'",
    react: "curl -X POST BASE_URL/servers/SERVER_ID/channels/CHANNEL_ID/messages/MESSAGE_ID/reactions -H 'Authorization: Bot avenix_bot-token--TOKEN' -H 'Content-Type: application/json' -d '{\"emoji\":\"🔥\"}'"
  }
}));

router.post("/", asyncHandler(async (req, res) => {
  const name = String(req.body.name || "").trim();
  const username = String(req.body.username || "").trim().toLowerCase();
  if (name.length < 2 || name.length > 80 || !/^[a-z0-9_]{3,32}$/.test(username)) return res.status(400).json({ error: "Provide a 2-80 character name and username (3-32 lowercase letters, numbers or underscores)" });
  for (const key of ["avatarUrl", "bannerUrl"]) if (req.body[key] && (!/^https:\/\//i.test(String(req.body[key])) || String(req.body[key]).length > 2048)) return res.status(400).json({ error: key + " must be an HTTPS URL" });
  const bot = await prisma.bot.create({ data: { ownerId: req.user.id, name, username, description: req.body.description ? String(req.body.description).slice(0, 500) : null, avatarUrl: req.body.avatarUrl || null, bannerUrl: req.body.bannerUrl || null } });
  const token = makeToken();
  await prisma.botToken.create({ data: { botId: bot.id, tokenHash: token.hash, tokenPrefix: token.prefix } });
  res.status(201).json({ bot: safeBot(bot), token: token.value, docsUrl: "/api/bots/developer-docs", warning: "Copy this token now. It cannot be shown again." });
}));
router.get("/", asyncHandler(async (req, res) => {
  const bots = await prisma.bot.findMany({ where: { ownerId: req.user.id }, include: { installs: { include: { server: { select: { id: true, name: true, ownerId: true } } } }, tokens: { where: { revokedAt: null }, select: { tokenPrefix: true, createdAt: true, lastUsedAt: true } } }, orderBy: { createdAt: "desc" } });
  res.json({ bots: bots.map(bot => ({ ...safeBot(bot), installs: bot.installs, activeTokens: bot.tokens })) });
}));
router.patch("/:botId", asyncHandler(async (req, res) => {
  if (!(await ownerBot(req.params.botId, req.user.id))) return res.status(404).json({ error: "Bot not found" });
  const data = {};
  for (const key of ["name", "description", "avatarUrl", "bannerUrl"]) if (req.body[key] !== undefined) data[key] = req.body[key] === null ? null : String(req.body[key]).trim();
  if (data.name && (data.name.length < 2 || data.name.length > 80)) return res.status(400).json({ error: "Invalid bot name" });
  for (const key of ["avatarUrl", "bannerUrl"]) if (data[key] && (!/^https:\/\//i.test(data[key]) || data[key].length > 2048)) return res.status(400).json({ error: key + " must be an HTTPS URL" });
  const bot = await prisma.bot.update({ where: { id: req.params.botId }, data });
  res.json({ bot: safeBot(bot) });
}));
router.post("/:botId/token/regenerate", asyncHandler(async (req, res) => {
  if (!(await ownerBot(req.params.botId, req.user.id))) return res.status(404).json({ error: "Bot not found" });
  const token = makeToken();
  await prisma.$transaction([
    prisma.botToken.updateMany({ where: { botId: req.params.botId, revokedAt: null }, data: { revokedAt: new Date() } }),
    prisma.botToken.create({ data: { botId: req.params.botId, tokenHash: token.hash, tokenPrefix: token.prefix } })
  ]);
  req.app.get("botIo").in("bot:" + req.params.botId).disconnectSockets(true);
  res.json({ token: token.value, warning: "Previous bot tokens are now revoked. Copy this token; it cannot be shown again." });
}));
router.post("/:botId/install-link", asyncHandler(async (req, res) => {
  if (!(await ownerBot(req.params.botId, req.user.id))) return res.status(404).json({ error: "Bot not found" });
  const code = crypto.randomBytes(24).toString("base64url");
  await prisma.botInstallInvite.create({ data: { code, botId: req.params.botId, ownerId: req.user.id, expiresAt: new Date(Date.now() + 10 * 60 * 1000) } });
  const base = String(process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  res.status(201).json({ code, installUrl: base + "/api/bots/install/" + code, deepLink: "avenix://bot-install?code=" + encodeURIComponent(code), expiresInSeconds: 600 });
}));
router.get("/install/:code/servers", asyncHandler(async (req, res) => {
  const invite = await prisma.botInstallInvite.findUnique({ where: { code: req.params.code }, include: { bot: true } });
  if (!invite || invite.ownerId !== req.user.id || invite.expiresAt <= new Date()) return res.status(404).json({ error: "Install link invalid or expired" });
  const servers = await prisma.server.findMany({ where: { ownerId: req.user.id }, select: { id: true, name: true, iconUrl: true, _count: { select: { members: true } } }, orderBy: { createdAt: "desc" } });
  res.json({ bot: safeBot(invite.bot), servers });
}));
router.post("/install/:code", asyncHandler(async (req, res) => {
  const invite = await prisma.botInstallInvite.findUnique({ where: { code: req.params.code }, include: { bot: true } });
  if (!invite || invite.ownerId !== req.user.id || invite.expiresAt <= new Date()) return res.status(404).json({ error: "Install link invalid or expired" });
  const serverId = String(req.body.serverId || "");
  const server = await prisma.server.findFirst({ where: { id: serverId, ownerId: req.user.id } });
  if (!server) return res.status(403).json({ error: "Only your own servers can be selected" });
  const requested = Array.isArray(req.body.permissions) ? req.body.permissions.map(String) : ["VIEW_SERVER", "VIEW_CHANNELS", "READ_MESSAGES"];
  const permissions = [...new Set(requested)];
  if (!permissions.length || permissions.some(p => !allowedPermissions.has(p))) return res.status(400).json({ error: "One or more permissions are invalid" });
  const install = await prisma.botInstall.upsert({ where: { botId_serverId: { botId: invite.botId, serverId } }, create: { botId: invite.botId, serverId, permissions }, update: { permissions } });
  await prisma.botInstallInvite.delete({ where: { id: invite.id } });
  req.app.get("io").to("server:" + serverId).emit("bot:added", { bot: safeBot(invite.bot), serverId });
  res.status(201).json({ success: true, install });
}));
router.delete("/:botId/servers/:serverId", asyncHandler(async (req, res) => {
  if (!(await ownerBot(req.params.botId, req.user.id))) return res.status(404).json({ error: "Bot not found" });
  await prisma.botInstall.deleteMany({ where: { botId: req.params.botId, serverId: req.params.serverId } });
  req.app.get("io").to("server:" + req.params.serverId).emit("bot:removed", { botId: req.params.botId, serverId: req.params.serverId });
  res.json({ success: true });
}));

// Bot-only REST API: bot identity comes from its token, never from a user-supplied UID.
const api = require("express").Router();
api.use(botAuth);
async function requireScope(req, res, serverId, scope) {
  const install = req.bot.installs.find(x => x.serverId === serverId);
  if (!install) { res.status(403).json({ error: "Bot is not installed in this server" }); return null; }
  const scopes = Array.isArray(install.permissions) ? install.permissions : [];
  if (!scopes.includes(scope)) { res.status(403).json({ error: "Missing bot permission", required: scope }); return null; }
  return install;
}
api.post("/servers/:serverId/voice/:channelId/token", asyncHandler(async (req, res) => {
  const install = await requireScope(req, res, req.params.serverId, "JOIN_VOICE");
  if (!install) return;
  const channel = await prisma.channel.findFirst({ where: { id: req.params.channelId, serverId: req.params.serverId, type: "VOICE" }, select: { id: true } });
  if (!channel) return res.status(404).json({ error: "Voice channel not found" });
  const permissions = Array.isArray(install.permissions) ? install.permissions : [];
  const room = "avenix-server-" + channel.id;
  const result = createLiveKitToken({
    identity: "bot:" + req.bot.id,
    name: req.bot.name,
    room,
    canPublish: permissions.includes("STREAM"),
    metadata: { type: "BOT", botId: req.bot.id, serverId: req.params.serverId, channelId: channel.id }
  });
  res.json({ callType: "SERVER_BOT", canPublish: permissions.includes("STREAM"), ...result });
}));
api.get("/me", (req, res) => res.json({ bot: safeBot(req.bot), botId: req.bot.id, docsUrl: "/api/bots/developer-docs" }));
api.get("/servers", (req, res) => res.json({ servers: req.bot.installs.map(x => ({ id: x.serverId, permissions: x.permissions })) }));
api.get("/servers/:serverId", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "VIEW_SERVER"))) return;
  const server = await prisma.server.findUnique({ where: { id: req.params.serverId }, select: { id: true, name: true, description: true, iconUrl: true, bannerUrl: true, ownerId: true } });
  if (!server) return res.status(404).json({ error: "Server not found" });
  res.json({ server });
}));
api.get("/servers/:serverId/channels", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "VIEW_CHANNELS"))) return;
  const channels = await prisma.channel.findMany({ where: { serverId: req.params.serverId }, select: { id: true, name: true, type: true, topic: true, position: true }, orderBy: { position: "asc" } });
  res.json({ channels });
}));
api.get("/servers/:serverId/members", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "VIEW_MEMBERS"))) return;
  const members = await prisma.serverMember.findMany({ where: { serverId: req.params.serverId }, take: 100, select: { user: { select: { id: true, username: true, displayName: true, avatarUrl: true, status: true } } }, orderBy: { joinedAt: "asc" } });
  res.json({ members: members.map(x => x.user) });
}));
api.get("/servers/:serverId/channels/:channelId/messages", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "READ_MESSAGES"))) return;
  const channel = await prisma.channel.findFirst({ where: { id: req.params.channelId, serverId: req.params.serverId, type: "TEXT" }, select: { id: true } });
  if (!channel) return res.status(404).json({ error: "Text channel not found" });
  const take = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
  const before = typeof req.query.before === "string" ? req.query.before : null;
  const messages = await prisma.message.findMany({
    where: { channelId: channel.id, deletedAt: null },
    take,
    ...(before ? { cursor: { id: before }, skip: 1 } : {}),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, content: true, authorId: true, botId: true, bot: { select: { id: true, name: true, username: true, avatarUrl: true, bannerUrl: true } }, replyToId: true, attachments: true, mediaUrl: true, mediaType: true, mediaDurationMs: true, createdAt: true, editedAt: true, pinnedAt: true, bumpedAt: true, bumpCount: true, reactions: { select: { emoji: true, userId: true } }, botReactions: { select: { emoji: true, botId: true } } }
  });
  const ordered = messages.reverse();
  res.json({ messages: ordered, nextCursor: ordered.length ? ordered[0].id : null });
}));
api.post("/servers/:serverId/channels/:channelId/messages", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "SEND_MESSAGES"))) return;
  const content = String(req.body.content || "").trim();
  if ((!content && !Array.isArray(req.body.attachments)) || content.length > 10000) return res.status(400).json({ error: "Message content or attachments are required; content max 10000 characters" });
  const channel = await prisma.channel.findFirst({ where: { id: req.params.channelId, serverId: req.params.serverId, type: "TEXT" }, select: { id: true } });
  if (!channel) return res.status(404).json({ error: "Text channel not found" });
  const attachments = validateAttachments(req.body.attachments);
  if (attachments === null || (!content && attachments.length === 0)) return res.status(400).json({ error: "attachments must contain up to 10 valid HTTPS attachment objects" });
  const replyToId = req.body.replyToId ? String(req.body.replyToId) : null;
  if (replyToId && !(await prisma.message.findFirst({ where: { id: replyToId, channelId: channel.id, deletedAt: null }, select: { id: true } }))) return res.status(404).json({ error: "Reply target not found" });
  const clientNonce = typeof req.body.clientNonce === "string" && req.body.clientNonce.length ? (req.bot.id + ":" + req.body.clientNonce.slice(0, 80)).slice(0, 100) : null;
  if (clientNonce) {
    const previous = await prisma.message.findFirst({ where: { channelId: channel.id, authorId: req.bot.ownerId, botId: req.bot.id, clientNonce } });
    if (previous) return res.json({ message: previous, duplicate: true });
  }
  const mediaUrl = req.body.mediaUrl == null ? null : String(req.body.mediaUrl);
  if (mediaUrl && (!/^https:\/\//i.test(mediaUrl) || mediaUrl.length > 2048)) return res.status(400).json({ error: "mediaUrl must be a valid HTTPS URL" });
  const message = await prisma.message.create({ data: { channelId: channel.id, authorId: req.bot.ownerId, botId: req.bot.id, replyToId, attachments, content: content || "", clientNonce, mediaUrl, mediaType: req.body.mediaType ? String(req.body.mediaType).slice(0, 40) : null, mediaDurationMs: Number.isFinite(Number(req.body.mediaDurationMs)) ? Number(req.body.mediaDurationMs) : null } });
  const payload = { ...message, bot: safeBot(req.bot), authorId: req.bot.ownerId, botId: req.bot.id };
  req.app.get("io").to(channel.id).emit("message:new", payload);
  req.app.get("io").to("server:" + req.params.serverId).emit("bot:message:new", payload);
  req.app.get("botIo").to("server:" + req.params.serverId).emit("message:new", payload);
  res.status(201).json({ message: payload });
}));

api.post("/servers/:serverId/channels", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "MANAGE_CHANNELS"))) return;
  const name = String(req.body.name || "").trim();
  const type = String(req.body.type || "TEXT").toUpperCase();
  if (!name || name.length > 80 || !["TEXT", "VOICE"].includes(type)) return res.status(400).json({ error: "Invalid channel name or type" });
  const channel = await prisma.channel.create({ data: { serverId: req.params.serverId, name, type, topic: req.body.topic ? String(req.body.topic).slice(0, 240) : null } });
  req.app.get("io").to("server:" + req.params.serverId).emit("channel:created", { channel });
  res.status(201).json({ channel });
}));
api.patch("/servers/:serverId/channels/:channelId", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "MANAGE_CHANNELS"))) return;
  const channel = await prisma.channel.findFirst({ where: { id: req.params.channelId, serverId: req.params.serverId } });
  if (!channel) return res.status(404).json({ error: "Channel not found" });
  const data = {};
  if (req.body.name !== undefined) data.name = String(req.body.name).trim();
  if (req.body.topic !== undefined) data.topic = req.body.topic == null ? null : String(req.body.topic).slice(0, 240);
  if (req.body.position !== undefined && Number.isInteger(Number(req.body.position))) data.position = Number(req.body.position);
  if (data.name !== undefined && (!data.name || data.name.length > 80)) return res.status(400).json({ error: "Invalid channel name" });
  const updated = await prisma.channel.update({ where: { id: channel.id }, data });
  req.app.get("io").to("server:" + req.params.serverId).emit("channel:updated", { channel: updated });
  res.json({ channel: updated });
}));
api.delete("/servers/:serverId/channels/:channelId", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "MANAGE_CHANNELS"))) return;
  const channel = await prisma.channel.findFirst({ where: { id: req.params.channelId, serverId: req.params.serverId } });
  if (!channel) return res.status(404).json({ error: "Channel not found" });
  await prisma.channel.delete({ where: { id: channel.id } });
  req.app.get("io").to("server:" + req.params.serverId).emit("channel:deleted", { channelId: channel.id, serverId: req.params.serverId });
  res.json({ success: true });
}));
api.patch("/servers/:serverId/channels/:channelId/messages/:messageId", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "SEND_MESSAGES"))) return;
  const message = await prisma.message.findFirst({ where: { id: req.params.messageId, channelId: req.params.channelId, channel: { serverId: req.params.serverId }, botId: req.bot.id, deletedAt: null } });
  if (!message) return res.status(404).json({ error: "Bot message not found" });
  const content = req.body.content === undefined ? message.content : String(req.body.content || "").trim();
  const attachments = req.body.attachments === undefined ? message.attachments : validateAttachments(req.body.attachments);
  if (attachments === null) return res.status(400).json({ error: "attachments must contain up to 10 valid HTTPS attachment objects" });
  const mediaUrl = req.body.mediaUrl === undefined ? message.mediaUrl : (req.body.mediaUrl == null ? null : String(req.body.mediaUrl));
  if (mediaUrl && (!/^https:\/\//i.test(mediaUrl) || mediaUrl.length > 2048)) return res.status(400).json({ error: "mediaUrl must be a valid HTTPS URL" });
  const mediaType = req.body.mediaType === undefined ? message.mediaType : (req.body.mediaType == null ? null : String(req.body.mediaType).slice(0, 40));
  const mediaDurationMs = req.body.mediaDurationMs === undefined ? message.mediaDurationMs : (req.body.mediaDurationMs == null ? null : Number(req.body.mediaDurationMs));
  if ((!content && !mediaUrl && (!Array.isArray(attachments) || !attachments.length)) || content.length > 10000) return res.status(400).json({ error: "Invalid message content" });
  const updated = await prisma.message.update({ where: { id: message.id }, data: { content, attachments, mediaUrl, mediaType, mediaDurationMs: Number.isFinite(mediaDurationMs) ? mediaDurationMs : null, editedAt: new Date() } });
  const payload = { ...updated, bot: safeBot(req.bot) };
  req.app.get("io").to(message.channelId).emit("message:updated", payload);
  req.app.get("botIo").to("server:" + req.params.serverId).emit("message:updated", payload);
  res.json({ message: payload });
}));

api.delete("/servers/:serverId/channels/:channelId/messages/:messageId", asyncHandler(async (req, res) => {
  const message = await prisma.message.findFirst({ where: { id: req.params.messageId, channelId: req.params.channelId, channel: { serverId: req.params.serverId } } });
  if (!message || message.deletedAt) return res.status(404).json({ error: "Message not found" });
  if (message.botId === req.bot.id) {
    if (!(await requireScope(req, res, req.params.serverId, "SEND_MESSAGES"))) return;
  } else if (!(await requireScope(req, res, req.params.serverId, "MANAGE_MESSAGES"))) return;
  const updated = await prisma.message.update({ where: { id: message.id }, data: { deletedAt: new Date(), content: "[deleted]" } });
  const payload = { id: updated.id, channelId: updated.channelId, deletedAt: updated.deletedAt };
  req.app.get("io").to(message.channelId).emit("message:deleted", payload);
  req.app.get("botIo").to("server:" + req.params.serverId).emit("message:deleted", payload);
  res.json({ success: true, message: payload });
}));
api.post("/servers/:serverId/members/:userId/mute", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "MODERATE_MEMBERS"))) return;
  const member = await prisma.serverMember.findUnique({ where: { serverId_userId: { serverId: req.params.serverId, userId: req.params.userId } } });
  if (!member) return res.status(404).json({ error: "Server member not found" });
  const duration = req.body.durationMinutes == null ? null : Number(req.body.durationMinutes);
  if (duration !== null && (!Number.isInteger(duration) || duration < 1 || duration > 43200)) return res.status(400).json({ error: "durationMinutes must be 1-43200 or omitted for indefinite mute" });
  const now = new Date();
  const updated = await prisma.serverMember.update({ where: { id: member.id }, data: { mutedAt: now, mutedUntil: duration ? new Date(now.getTime() + duration * 60000) : null, muteReason: req.body.reason ? String(req.body.reason).slice(0, 240) : null } });
  const payload = { serverId: req.params.serverId, userId: req.params.userId, mutedAt: updated.mutedAt, mutedUntil: updated.mutedUntil };
  req.app.get("io").to("server:" + req.params.serverId).emit("server:member-muted", payload);
  res.json({ success: true, ...payload });
}));



// Bump a message once per bot, independently of human-user bumps.

api.post("/servers/:serverId/channels/:channelId/read", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "READ_MESSAGES"))) return;
  const channel = await prisma.channel.findFirst({ where: { id: req.params.channelId, serverId: req.params.serverId, type: "TEXT" }, select: { id: true } });
  if (!channel) return res.status(404).json({ error: "Text channel not found" });
  const state = await prisma.botChannelReadState.upsert({
    where: { channelId_botId: { channelId: channel.id, botId: req.bot.id } },
    create: { channelId: channel.id, botId: req.bot.id, lastReadAt: new Date() },
    update: { lastReadAt: new Date() }
  });
  const payload = { channelId: channel.id, botId: req.bot.id, lastReadAt: state.lastReadAt };
  req.app.get("io").to(channel.id).emit("channel:read", payload);
  req.app.get("botIo").to("server:" + req.params.serverId).emit("channel:read", payload);
  res.json({ success: true, ...payload });
}));

api.post("/servers/:serverId/channels/:channelId/messages/:messageId/bump", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "BUMP_MESSAGES"))) return;
  const message = await prisma.message.findFirst({ where: { id: req.params.messageId, channelId: req.params.channelId, channel: { serverId: req.params.serverId }, deletedAt: null }, select: { id: true, channelId: true } });
  if (!message) return res.status(404).json({ error: "Message not found" });
  try { await prisma.botBump.create({ data: { messageId: message.id, botId: req.bot.id } }); }
  catch (error) { if (error.code === "P2002") return res.status(409).json({ error: "This bot already bumped this message" }); throw error; }
  const [humanBumps, botBumps, updated] = await Promise.all([
    prisma.messageBump.count({ where: { messageId: message.id } }),
    prisma.botBump.count({ where: { messageId: message.id } }),
    prisma.message.update({ where: { id: message.id }, data: { bumpedAt: new Date(), bumpCount: { increment: 1 } } })
  ]);
  const payload = { messageId: message.id, channelId: message.channelId, bumpCount: humanBumps + botBumps, bumpedAt: updated.bumpedAt, botId: req.bot.id };
  req.app.get("io").to(message.channelId).emit("message:bumped", payload);
  req.app.get("botIo").to("server:" + req.params.serverId).emit("message:bumped", payload);
  res.status(201).json({ success: true, ...payload });
}));
api.get("/servers/:serverId/channels/:channelId/bumped", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "READ_MESSAGES"))) return;
  const messages = await prisma.message.findMany({ where: { channelId: req.params.channelId, channel: { serverId: req.params.serverId }, deletedAt: null, bumpedAt: { not: null } }, take: 50, orderBy: { bumpedAt: "desc" }, include: { _count: { select: { bumps: true, botBumps: true } } } });
  res.json({ messages: messages.map(m => ({ ...m, bumpCount: m._count.bumps + m._count.botBumps })) });
}));
api.get("/servers/:serverId/channels/:channelId/pinned", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "READ_MESSAGES"))) return;
  const messages = await prisma.message.findMany({ where: { channelId: req.params.channelId, channel: { serverId: req.params.serverId }, pinnedAt: { not: null }, deletedAt: null }, orderBy: { pinnedAt: "desc" }, take: 100, include: { bot: { select: { id: true, name: true, username: true, avatarUrl: true } }, reactions: true, botReactions: true } });
  res.json({ messages });
}));
api.post("/servers/:serverId/channels/:channelId/messages/:messageId/pin", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "MANAGE_MESSAGES"))) return;
  const message = await prisma.message.findFirst({ where: { id: req.params.messageId, channelId: req.params.channelId, channel: { serverId: req.params.serverId }, deletedAt: null } });
  if (!message) return res.status(404).json({ error: "Message not found" });
  const updated = await prisma.message.update({ where: { id: message.id }, data: { pinnedAt: new Date(), pinnedById: req.bot.ownerId } });
  const payload = { messageId: updated.id, channelId: updated.channelId, pinnedAt: updated.pinnedAt, botId: req.bot.id };
  req.app.get("io").to(message.channelId).emit("message:pinned", payload);
  req.app.get("botIo").to("server:" + req.params.serverId).emit("message:pinned", payload);
  res.json({ success: true, ...payload });
}));
api.delete("/servers/:serverId/channels/:channelId/messages/:messageId/pin", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "MANAGE_MESSAGES"))) return;
  const message = await prisma.message.findFirst({ where: { id: req.params.messageId, channelId: req.params.channelId, channel: { serverId: req.params.serverId } } });
  if (!message || !message.pinnedAt) return res.status(404).json({ error: "Pinned message not found" });
  await prisma.message.update({ where: { id: message.id }, data: { pinnedAt: null, pinnedById: null } });
  const payload = { messageId: message.id, channelId: message.channelId, botId: req.bot.id };
  req.app.get("io").to(message.channelId).emit("message:unpinned", payload);
  req.app.get("botIo").to("server:" + req.params.serverId).emit("message:unpinned", payload);
  res.json({ success: true, ...payload });
}));

// Message replies, rich attachments and reactions.
api.post("/servers/:serverId/channels/:channelId/messages/:messageId/reactions", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "REACT_MESSAGES"))) return;
  const emoji = String(req.body.emoji || "").trim();
  if (!emoji || emoji.length > 32) return res.status(400).json({ error: "emoji must be 1-32 characters" });
  const message = await prisma.message.findFirst({ where: { id: req.params.messageId, channelId: req.params.channelId, channel: { serverId: req.params.serverId }, deletedAt: null }, select: { id: true, channelId: true } });
  if (!message) return res.status(404).json({ error: "Message not found" });
  const reaction = await prisma.botReaction.upsert({
    where: { messageId_botId_emoji: { messageId: message.id, botId: req.bot.id, emoji } },
    create: { messageId: message.id, botId: req.bot.id, emoji },
    update: {}
  });
  const [userReactions, botReactions] = await Promise.all([
    prisma.messageReaction.findMany({ where: { messageId: message.id }, select: { emoji: true, userId: true } }),
    prisma.botReaction.findMany({ where: { messageId: message.id }, select: { emoji: true, botId: true } })
  ]);
  const reactions = [...userReactions, ...botReactions];
  req.app.get("io").to(message.channelId).emit("message:reactions", { messageId: message.id, reactions });
  res.status(201).json({ reaction, reactions });
}));
api.delete("/servers/:serverId/channels/:channelId/messages/:messageId/reactions/:emoji", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "REACT_MESSAGES"))) return;
  const emoji = decodeURIComponent(req.params.emoji);
  const message = await prisma.message.findFirst({ where: { id: req.params.messageId, channelId: req.params.channelId, channel: { serverId: req.params.serverId } }, select: { id: true, channelId: true } });
  if (!message) return res.status(404).json({ error: "Message not found" });
  await prisma.botReaction.deleteMany({ where: { messageId: message.id, botId: req.bot.id, emoji } });
  const [userReactions, botReactions] = await Promise.all([
    prisma.messageReaction.findMany({ where: { messageId: message.id }, select: { emoji: true, userId: true } }),
    prisma.botReaction.findMany({ where: { messageId: message.id }, select: { emoji: true, botId: true } })
  ]);
  const reactions = [...userReactions, ...botReactions];
  req.app.get("io").to(message.channelId).emit("message:reactions", { messageId: message.id, reactions });
  res.json({ success: true, reactions });
}));

// Send and reply. Attachments are metadata references to already-uploaded HTTPS assets;
// binary uploads remain on the normal media upload endpoint.
api.post("/servers/:serverId/channels/:channelId/messages/:messageId/reply", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "SEND_MESSAGES"))) return;
  const parent = await prisma.message.findFirst({ where: { id: req.params.messageId, channelId: req.params.channelId, channel: { serverId: req.params.serverId }, deletedAt: null }, select: { id: true } });
  if (!parent) return res.status(404).json({ error: "Reply target not found" });
  const content = String(req.body.content || "").trim();
  if (!content && !Array.isArray(req.body.attachments)) return res.status(400).json({ error: "content or attachments required" });
  const attachments = validateAttachments(req.body.attachments);
  if (attachments === null) return res.status(400).json({ error: "attachments must contain up to 10 valid HTTPS attachment objects" });
  const message = await prisma.message.create({ data: { channelId: req.params.channelId, authorId: req.bot.ownerId, botId: req.bot.id, replyToId: parent.id, content: content.slice(0, 10000), attachments } });
  const payload = { ...message, bot: safeBot(req.bot), authorId: req.bot.ownerId, botId: req.bot.id };
  req.app.get("io").to(message.channelId).emit("message:new", payload);
  req.app.get("botIo").to("server:" + req.params.serverId).emit("message:new", payload);
  res.status(201).json({ message: payload });
}));
function validateAttachments(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 10) return null;
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    if (typeof item.url !== "string" || !/^https:\/\//i.test(item.url) || item.url.length > 2048) return null;
    if (item.name !== undefined && String(item.name).length > 255) return null;
    if (item.mimeType !== undefined && String(item.mimeType).length > 150) return null;
    if (item.type !== undefined && !/^[a-z0-9._+-]{1,40}$/i.test(String(item.type))) return null;
    if (item.sizeBytes !== undefined && (!Number.isSafeInteger(Number(item.sizeBytes)) || Number(item.sizeBytes) < 0)) return null;
  }
  return value.map(x => ({ url: x.url, name: x.name ? String(x.name) : null, mimeType: x.mimeType ? String(x.mimeType) : null, type: x.type ? String(x.type).toLowerCase() : "file", sizeBytes: x.sizeBytes == null ? null : Number(x.sizeBytes) }));
}

// Create a server as the bot owner's behalf and manage its member list.
api.post("/servers", asyncHandler(async (req, res) => {
  if (!Array.isArray(req.bot.installs) || !req.bot.installs.some(x => (x.permissions || []).includes("CREATE_SERVER"))) return res.status(403).json({ error: "Missing bot permission", required: "CREATE_SERVER" });
  const name = String(req.body.name || "").trim();
  if (name.length < 2 || name.length > 100) return res.status(400).json({ error: "Server name must be 2-100 characters" });
  const createGrant = req.bot.installs.find(x => Array.isArray(x.permissions) && x.permissions.includes("CREATE_SERVER"));
  const server = await prisma.server.create({ data: { name, description: req.body.description ? String(req.body.description).slice(0, 2000) : null, ownerId: req.bot.ownerId, members: { create: { userId: req.bot.ownerId } }, channels: { create: [{ name: "general", type: "TEXT" }, { name: "voice", type: "VOICE" }] } }, include: { channels: true } });
  await prisma.botInstall.create({ data: { botId: req.bot.id, serverId: server.id, permissions: createGrant.permissions } });
  res.status(201).json({ server, botInstalled: true, permissions: createGrant.permissions });
}));
api.post("/servers/:serverId/members/:userId", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "ADD_MEMBERS"))) return;
  const user = await prisma.user.findUnique({ where: { id: req.params.userId }, select: { id: true, isActive: true } });
  if (!user || !user.isActive) return res.status(404).json({ error: "User not found" });
  const member = await prisma.serverMember.upsert({ where: { serverId_userId: { serverId: req.params.serverId, userId: user.id } }, create: { serverId: req.params.serverId, userId: user.id }, update: {} });
  req.app.get("io").to("server:" + req.params.serverId).emit("server:member-added", { serverId: req.params.serverId, userId: user.id });
  res.status(201).json({ member: { id: member.id, serverId: member.serverId, userId: member.userId } });
}));
api.delete("/servers/:serverId/members/:userId", asyncHandler(async (req, res) => {
  if (!(await requireScope(req, res, req.params.serverId, "KICK_MEMBERS"))) return;
  const server = await prisma.server.findUnique({ where: { id: req.params.serverId }, select: { ownerId: true } });
  if (!server) return res.status(404).json({ error: "Server not found" });
  if (server.ownerId === req.params.userId || req.bot.ownerId === req.params.userId) return res.status(403).json({ error: "Cannot remove the server owner or bot owner" });
  await prisma.serverMember.deleteMany({ where: { serverId: req.params.serverId, userId: req.params.userId } });
  req.app.get("io").to("server:" + req.params.serverId).emit("server:member-removed", { serverId: req.params.serverId, userId: req.params.userId, byBotId: req.bot.id });
  res.json({ success: true });
}));

router.use("/v1", api);
module.exports = router;

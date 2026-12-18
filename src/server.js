require("./config/env");
const http = require("http");
const jwt = require("jsonwebtoken");
const { Server } = require("socket.io");
const app = require("./app");
const prisma = require("./config/prisma");
const { cleanupExpiredMedia } = require("./services/mediaCleanup");
const { cleanupExpiredStoriesAndNotes } = require("./services/storyCleanup");
const crypto = require("crypto");

const server = http.createServer(app);
const origins = (process.env.CLIENT_ORIGIN || "http://localhost:3000").split(",").map(x => x.trim());
const io = new Server(server, { cors: { origin: origins.includes("*") ? true : origins, credentials: true }, maxHttpBufferSize: 1e6, pingTimeout: 20000, pingInterval: 25000 });
app.set("io", io);
const botIo = io.of("/bot");
app.set("botIo", botIo);
botIo.use(async (socket, next) => {
  try {
    const raw = socket.handshake.auth?.token || socket.handshake.headers?.authorization?.replace(/^Bot /, "");
    if (typeof raw !== "string" || !raw.startsWith("avenix_bot-token--")) return next(new Error("Bot token required"));
    const tokenHash = crypto.createHash("sha256").update(raw).digest("hex");
    const token = await prisma.botToken.findUnique({ where: { tokenHash }, include: { bot: { include: { installs: true } } } });
    if (!token || token.revokedAt || !token.bot.isActive) return next(new Error("Invalid bot token"));
    socket.bot = token.bot;
    socket.join("bot:" + token.bot.id);
    socket.botTokenId = token.id;
    await prisma.botToken.update({ where: { id: token.id }, data: { lastUsedAt: new Date() } });
    next();
  } catch { next(new Error("Invalid bot token")); }
});
botIo.on("connection", socket => {
  for (const install of socket.bot.installs) {
    const scopes = Array.isArray(install.permissions) ? install.permissions : [];
    if (scopes.includes("READ_MESSAGES")) socket.join("server:" + install.serverId);
  }
  socket.emit("bot:ready", { botId: socket.bot.id, servers: socket.bot.installs.map(x => x.serverId) });
  socket.on("bot:ping", () => socket.emit("bot:pong", { at: Date.now() }));
  socket.on("typing:start", async payload => {
    if (!payload || typeof payload.serverId !== "string" || typeof payload.channelId !== "string" || !getInstallForTyping(socket.bot.installs, payload.serverId, "SEND_MESSAGES")) return;
    const channel = await prisma.channel.findFirst({ where: { id: payload.channelId, serverId: payload.serverId, type: "TEXT" }, select: { id: true } }).catch(() => null);
    if (channel) io.to(channel.id).emit("typing:start", { channelId: channel.id, botId: socket.bot.id, name: socket.bot.name, isBot: true });
  });
  socket.on("typing:stop", async payload => {
    if (!payload || typeof payload.serverId !== "string" || typeof payload.channelId !== "string" || !getInstallForTyping(socket.bot.installs, payload.serverId, "SEND_MESSAGES")) return;
    const channel = await prisma.channel.findFirst({ where: { id: payload.channelId, serverId: payload.serverId, type: "TEXT" }, select: { id: true } }).catch(() => null);
    if (channel) io.to(channel.id).emit("typing:stop", { channelId: channel.id, botId: socket.bot.id, isBot: true });
  });
  const getInstall = (serverId, scope) => {
    const install = socket.bot.installs.find(x => x.serverId === serverId);
    return install && Array.isArray(install.permissions) && install.permissions.includes(scope) ? install : null;
  };

  // Socket-first bot message send with acknowledgement and retry-safe clientNonce.
  socket.on("message:send", async (payload, acknowledge) => {
    const ack = typeof acknowledge === "function" ? acknowledge : () => {};
    try {
      if (!payload || typeof payload.serverId !== "string" || typeof payload.channelId !== "string" || !getInstall(payload.serverId, "SEND_MESSAGES")) return ack({ ok: false, error: "Missing SEND_MESSAGES permission or serverId/channelId" });
      const channel = await prisma.channel.findFirst({ where: { id: payload.channelId, serverId: payload.serverId, type: "TEXT" }, select: { id: true } });
      if (!channel) return ack({ ok: false, error: "Text channel not found" });
      const content = typeof payload.content === "string" ? payload.content.trim() : "";
      const attachments = payload.attachments === undefined ? [] : payload.attachments;
      if (!Array.isArray(attachments) || attachments.length > 10 || (!content && attachments.length === 0) || content.length > 10000) return ack({ ok: false, error: "Invalid message content or attachments" });
      if (attachments.some(item => !item || typeof item.url !== "string" || !/^https:\/\//i.test(item.url) || item.url.length > 2048)) return ack({ ok: false, error: "Attachments must use valid HTTPS URLs" });
      const replyToId = typeof payload.replyToId === "string" ? payload.replyToId : null;
      if (replyToId && !(await prisma.message.findFirst({ where: { id: replyToId, channelId: channel.id, deletedAt: null }, select: { id: true } }))) return ack({ ok: false, error: "Reply target not found" });
      const clientNonce = typeof payload.clientNonce === "string" && payload.clientNonce.length ? (socket.bot.id + ":" + payload.clientNonce.slice(0, 80)).slice(0, 100) : null;
      if (clientNonce) {
        const previous = await prisma.message.findFirst({ where: { channelId: channel.id, authorId: socket.bot.ownerId, botId: socket.bot.id, clientNonce } });
        if (previous) return ack({ ok: true, duplicate: true, message: previous });
      }
      const message = await prisma.message.create({
        data: { channelId: channel.id, authorId: socket.bot.ownerId, botId: socket.bot.id, content, attachments, replyToId, clientNonce,
          mediaUrl: typeof payload.mediaUrl === "string" && /^https:\/\//i.test(payload.mediaUrl) ? payload.mediaUrl : null,
          mediaType: typeof payload.mediaType === "string" ? payload.mediaType.slice(0, 40) : null,
          mediaDurationMs: Number.isFinite(Number(payload.mediaDurationMs)) ? Number(payload.mediaDurationMs) : null }
      });
      const messagePayload = { ...message, bot: { id: socket.bot.id, name: socket.bot.name, username: socket.bot.username, avatarUrl: socket.bot.avatarUrl, bannerUrl: socket.bot.bannerUrl } };
      io.to(channel.id).emit("message:new", messagePayload);
      botIo.to("server:" + payload.serverId).emit("message:new", messagePayload);
      ack({ ok: true, message: messagePayload });
    } catch (error) {
      if (error.code === "P2002" && payload?.clientNonce) {
        const previous = await prisma.message.findFirst({ where: { channelId: payload.channelId, authorId: socket.bot.ownerId, botId: socket.bot.id, clientNonce: (socket.bot.id + ":" + payload.clientNonce).slice(0, 100) } }).catch(() => null);
        if (previous) return ack({ ok: true, duplicate: true, message: previous });
      }
      ack({ ok: false, error: "Unable to send bot message" });
    }
  });
  socket.on("voice:join", async (payload, ack) => {
    const done = typeof ack === "function" ? ack : () => {};
    try {
      if (!payload || !getInstall(payload.serverId, "JOIN_VOICE")) return done({ ok: false, error: "Missing JOIN_VOICE permission" });
      const channel = await prisma.channel.findFirst({ where: { id: payload.channelId, serverId: payload.serverId, type: "VOICE" }, select: { id: true } });
      if (!channel) return done({ ok: false, error: "Voice channel not found" });
      const room = "bot-voice:" + payload.serverId + ":" + payload.channelId;
      await socket.join(room);
      io.to(channel.id).emit("voice:participant-joined", { channelId: channel.id, botId: socket.bot.id, isBot: true });
      done({ ok: true, channelId: channel.id, signalingOnly: true });
    } catch { done({ ok: false, error: "Unable to join voice channel" }); }
  });
  socket.on("voice:signal", async payload => {
    if (!payload || !getInstall(payload.serverId, "JOIN_VOICE") || typeof payload.channelId !== "string" || !payload.signal || typeof payload.signal !== "object" || JSON.stringify(payload.signal).length > 20000) return;
    const channel = await prisma.channel.findFirst({ where: { id: payload.channelId, serverId: payload.serverId, type: "VOICE" }, select: { id: true } }).catch(() => null);
    if (!channel) return;
    const eventName = ["voice:offer", "voice:answer", "voice:ice-candidate"].includes(payload.eventName) ? payload.eventName : "voice:offer";
    io.to(payload.channelId).emit(eventName, { channelId: payload.channelId, fromBotId: socket.bot.id, signal: payload.signal });
  });
  socket.on("voice:leave", payload => {
    if (!payload || !getInstall(payload.serverId, "JOIN_VOICE") || typeof payload.channelId !== "string") return;
    const room = "bot-voice:" + payload.serverId + ":" + payload.channelId;
    socket.leave(room);
    io.to(payload.channelId).emit("voice:participant-left", { channelId: payload.channelId, botId: socket.bot.id, isBot: true });
  });
  socket.on("stream:start", async (payload, ack) => {
    const done = typeof ack === "function" ? ack : () => {};
    if (!payload || !getInstall(payload.serverId, "STREAM")) return done({ ok: false, error: "Missing STREAM permission" });
    if (typeof payload.channelId !== "string") return done({ ok: false, error: "channelId is required" });
    const channel = await prisma.channel.findFirst({ where: { id: payload.channelId, serverId: payload.serverId, type: "VOICE" }, select: { id: true } }).catch(() => null);
    if (!channel) return done({ ok: false, error: "Voice channel not found" });
    const room = "bot-stream:" + payload.serverId + ":" + payload.channelId;
    socket.join(room);
    io.to(payload.channelId).emit("stream:started", { botId: socket.bot.id, socketId: socket.id, channelId: payload.channelId, isBot: true });
    done({ ok: true, signalingOnly: true });
  });
  socket.on("stream:signal", async payload => {
    if (!payload || !getInstall(payload.serverId, "STREAM") || typeof payload.channelId !== "string" || !payload.signal || typeof payload.signal !== "object" || JSON.stringify(payload.signal).length > 50000) return;
    const channel = await prisma.channel.findFirst({ where: { id: payload.channelId, serverId: payload.serverId, type: "VOICE" }, select: { id: true } }).catch(() => null);
    if (!channel) return;
    io.to(payload.channelId).emit("stream:signal", { botId: socket.bot.id, from: socket.id, channelId: payload.channelId, signal: payload.signal, isBot: true });
  });
  socket.on("stream:stop", async payload => {
    if (!payload || !getInstall(payload.serverId, "STREAM") || typeof payload.channelId !== "string") return;
    const channel = await prisma.channel.findFirst({ where: { id: payload.channelId, serverId: payload.serverId, type: "VOICE" }, select: { id: true } }).catch(() => null);
    if (!channel) return;
    const room = "bot-stream:" + payload.serverId + ":" + payload.channelId;
    socket.leave(room);
    io.to(payload.channelId).emit("stream:stopped", { botId: socket.bot.id, socketId: socket.id, channelId: payload.channelId, isBot: true });
  });
});

io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error("Authentication required"));
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const user = await prisma.user.findUnique({ where: { id: payload.sub }, select: { id: true, isActive: true } });
    if (!user || !user.isActive) return next(new Error("Account unavailable"));
    socket.userId = user.id;
    socket.join(`user:${user.id}`);
    next();
  } catch { next(new Error("Invalid token")); }
});

const activeUserSockets = new Map();
const activeCallInvites = new Map();

function getInstallForTyping(installs, serverId, scope) {
  const install = installs.find(x => x.serverId === serverId);
  return !!install && Array.isArray(install.permissions) && install.permissions.includes(scope);
}

io.on("connection", socket => {
  const joinedVoiceChannels = new Set();
  activeUserSockets.set(socket.userId, (activeUserSockets.get(socket.userId) || 0) + 1);
  prisma.user.findUnique({ where: { id: socket.userId }, select: { status: true, lastSeenAt: true } }).then(async user => {
    if (!user) return;
    const status = user.status === "OFFLINE" ? "ONLINE" : user.status;
    if (status !== user.status) await prisma.user.update({ where: { id: socket.userId }, data: { status } });
    io.to("presence:" + socket.userId).emit("presence:update", { userId: socket.userId, status: status === "INVISIBLE" ? "OFFLINE" : status, lastSeenAt: user.lastSeenAt });
  }).catch(() => {});

  socket.on("presence:watch", async (requestedIds, acknowledge) => {
    const ack = typeof acknowledge === "function" ? acknowledge : () => {};
    const ids = Array.isArray(requestedIds) ? [...new Set(requestedIds.filter(id => typeof id === "string" && id !== socket.userId))].slice(0, 100) : [];
    const allowed = [];
    for (const targetId of ids) {
      const [friend, sharedServer] = await Promise.all([
        prisma.friendship.findFirst({ where: { OR: [{ userAId: socket.userId, userBId: targetId }, { userAId: targetId, userBId: socket.userId }] }, select: { id: true } }),
        prisma.serverMember.findFirst({ where: { userId: socket.userId, server: { is: { members: { some: { userId: targetId } } } } }, select: { id: true } })
      ]);
      if (friend || sharedServer) {
        socket.join("presence:" + targetId);
        allowed.push(targetId);
      }
    }
    const states = await prisma.user.findMany({ where: { id: { in: allowed } }, select: { id: true, status: true, lastSeenAt: true, customStatus: true } });
    ack({ ok: true, presence: states.map(item => ({ userId: item.id, status: item.status === "INVISIBLE" ? "OFFLINE" : item.status, lastSeenAt: item.lastSeenAt, customStatus: item.customStatus })) });
  });


  socket.on("call:invite", async (payload, acknowledge) => {
    const ack = typeof acknowledge === "function" ? acknowledge : () => {};
    try {
      if (!payload || typeof payload.channelId !== "string") return ack({ ok: false, error: "channelId is required" });
      const callType = payload.callType === "SERVER" ? "SERVER" : "DM";
      const mediaType = payload.mediaType === "VIDEO" ? "VIDEO" : "AUDIO";
      let targets = [];
      let serverId = null;
      if (callType === "DM") {
        const channel = await prisma.channel.findFirst({
          where: { id: payload.channelId, type: { in: ["DM", "GROUP_DM"] }, participants: { some: { userId: socket.userId } } },
          include: { participants: { select: { userId: true } } }
        });
        if (!channel) return ack({ ok: false, error: "DM conversation not found" });
        targets = channel.participants.map(p => p.userId).filter(id => id !== socket.userId);
        const blocked = targets.length ? await prisma.userBlock.findFirst({ where: { OR: targets.flatMap(userId => [
          { blockerId: socket.userId, blockedId: userId }, { blockerId: userId, blockedId: socket.userId }
        ]) }, select: { id: true } }) : null;
        if (blocked) return ack({ ok: false, error: "Conversation unavailable" });
      } else {
        const channel = await prisma.channel.findFirst({
          where: { id: payload.channelId, type: "VOICE", server: { is: { members: { some: { userId: socket.userId } } } } },
          select: { id: true, serverId: true }
        });
        if (!channel) return ack({ ok: false, error: "Voice channel access denied" });
        serverId = channel.serverId;
        const members = await prisma.serverMember.findMany({ where: { serverId, userId: { not: socket.userId } }, select: { userId: true } });
        targets = members.map(member => member.userId);
      }
      const caller = await prisma.user.findUnique({ where: { id: socket.userId }, select: { id: true, username: true, displayName: true, avatarUrl: true } });
      for (const [key, value] of activeCallInvites) if (value.expiresAt < Date.now()) activeCallInvites.delete(key);
      const callId = crypto.randomUUID();
      const invite = { callId, callType, mediaType, channelId: payload.channelId, serverId, caller, createdAt: new Date().toISOString() };
      activeCallInvites.set(callId, { ...invite, callerId: socket.userId, targets, expiresAt: Date.now() + 45000 });
      for (const targetId of targets) io.to("user:" + targetId).emit("call:incoming", invite);
      ack({ ok: true, invite });
    } catch (error) {
      console.error("call:invite error", error);
      ack({ ok: false, error: "Unable to start call invitation" });
    }
  });

  socket.on("call:respond", async (payload, acknowledge) => {
    const ack = typeof acknowledge === "function" ? acknowledge : () => {};
    const invite = payload && typeof payload.callId === "string" ? activeCallInvites.get(payload.callId) : null;
    if (!invite || invite.expiresAt < Date.now() || !invite.targets.includes(socket.userId)) return ack({ ok: false, error: "Call invitation expired or unavailable" });
    const accepted = payload.accepted === true;
    io.to("user:" + invite.callerId).emit("call:response", { callId: invite.callId, channelId: invite.channelId, userId: socket.userId, accepted });
    
    ack({ ok: true, accepted });
  });

  socket.on("call:end", payload => {
    const invite = payload && typeof payload.callId === "string" ? activeCallInvites.get(payload.callId) : null;
    if (!invite || (invite.callerId !== socket.userId && !invite.targets.includes(socket.userId))) return;
    activeCallInvites.delete(invite.callId);
    const ended = { callId: invite.callId, channelId: invite.channelId, endedBy: socket.userId };
    io.to("user:" + invite.callerId).emit("call:ended", ended);
    for (const targetId of invite.targets) io.to("user:" + targetId).emit("call:ended", ended);
  });

  socket.on("server:join", async serverId => {
    if (typeof serverId !== "string") return;
    const membership = await prisma.serverMember.findUnique({ where: { serverId_userId: { serverId, userId: socket.userId } }, select: { id: true } }).catch(() => null);
    if (membership) socket.join(`server:${serverId}`);
  });

  socket.on("server:leave", serverId => {
    if (typeof serverId === "string") socket.leave(`server:${serverId}`);
  });

  socket.on("typing:start", async payload => {
    const channelId = typeof payload === "string" ? payload : payload?.channelId;
    if (typeof channelId !== "string" || !socket.rooms.has(channelId)) return;
    const channel = await prisma.channel.findUnique({ where: { id: channelId }, select: { id: true, serverId: true } }).catch(() => null);
    if (!channel) return;
    const user = await prisma.user.findUnique({ where: { id: socket.userId }, select: { id: true, username: true, displayName: true, avatarUrl: true } });
    io.to(channelId).emit("typing:start", { channelId, user, userId: socket.userId });
    if (channel.serverId) botIo.to("server:" + channel.serverId).emit("typing:start", { channelId, user, userId: socket.userId });
  });
  socket.on("typing:stop", async payload => {
    const channelId = typeof payload === "string" ? payload : payload?.channelId;
    if (typeof channelId !== "string" || !socket.rooms.has(channelId)) return;
    const channel = await prisma.channel.findUnique({ where: { id: channelId }, select: { id: true, serverId: true } }).catch(() => null);
    if (!channel) return;
    io.to(channelId).emit("typing:stop", { channelId, userId: socket.userId });
    if (channel.serverId) botIo.to("server:" + channel.serverId).emit("typing:stop", { channelId, userId: socket.userId });
  });

  socket.on("channel:join", async channelId => {
    try {
      if (typeof channelId !== "string" || channelId.length > 128) return;
      const channel = await prisma.channel.findUnique({
        where: { id: channelId },
        include: { server: { include: { members: { where: { userId: socket.userId }, select: { id: true } } } }, participants: { where: { userId: socket.userId }, select: { id: true } } }
      });
      if (!channel) return;
      if (channel.type === "DM" || channel.type === "GROUP_DM") {
        if (!channel.participants.length) return;
        const others = await prisma.channelParticipant.findMany({ where: { channelId, userId: { not: socket.userId } }, select: { userId: true } });
        const blocked = others.length ? await prisma.userBlock.findFirst({ where: { OR: others.flatMap(row => [
          { blockerId: socket.userId, blockedId: row.userId },
          { blockerId: row.userId, blockedId: socket.userId }
        ]) }, select: { id: true } }) : null;
        if (!blocked) socket.join(channelId);
      } else if (channel.server?.members?.length) {
        const membership = channel.server.members[0];
        if (membership) {
          socket.join(`server:${channel.serverId}`);
          if (channel.type !== "VOICE") socket.join(channelId);
        }
      }
    } catch (error) { console.error("channel:join error", error); }
  });


  // Socket-first send path: avoids a second HTTP round trip; clients should still use clientNonce for safe retries.
  socket.on("message:send", async (payload, acknowledge) => {
    const ack = typeof acknowledge === "function" ? acknowledge : () => {};
    try {
      if (!payload || typeof payload !== "object" || typeof payload.channelId !== "string") return ack({ ok: false, error: "channelId is required" });
      const content = typeof payload.content === "string" ? payload.content.trim() : "";
      if (!content || content.length > 10000) return ack({ ok: false, error: "Message must be 1-10000 characters" });
      const channel = await prisma.channel.findUnique({ where: { id: payload.channelId }, select: { id: true, type: true, serverId: true, slowmodeSeconds: true } });
      if (!channel || channel.type === "VOICE") return ack({ ok: false, error: "Text channel not found" });
      if (channel.serverId) {
        const member = await prisma.serverMember.findUnique({ where: { serverId_userId: { serverId: channel.serverId, userId: socket.userId } } });
        if (!member) return ack({ ok: false, error: "Channel access denied" });
        if (member.mutedAt && (!member.mutedUntil || member.mutedUntil > new Date())) return ack({ ok: false, error: "You are muted in this server", mutedUntil: member.mutedUntil });
        if (channel.slowmodeSeconds > 0) {
          const last = await prisma.message.findFirst({ where: { channelId: channel.id, authorId: socket.userId, deletedAt: null }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
          const wait = last ? Math.ceil((last.createdAt.getTime() + channel.slowmodeSeconds * 1000 - Date.now()) / 1000) : 0;
          if (wait > 0) return ack({ ok: false, error: "Channel slowmode is active", retryAfterSeconds: wait });
        }
      } else {
        const participant = await prisma.channelParticipant.findUnique({ where: { channelId_userId: { channelId: channel.id, userId: socket.userId } } });
        if (!participant) return ack({ ok: false, error: "Conversation access denied" });
        const others = await prisma.channelParticipant.findMany({ where: { channelId: channel.id, userId: { not: socket.userId } }, select: { userId: true } });
        const blocked = others.length ? await prisma.userBlock.findFirst({ where: { OR: others.flatMap(row => [
          { blockerId: socket.userId, blockedId: row.userId },
          { blockerId: row.userId, blockedId: socket.userId }
        ]) }, select: { id: true } }) : null;
        if (blocked) return ack({ ok: false, error: "Conversation unavailable" });
      }
      const clientNonce = typeof payload.clientNonce === "string" ? payload.clientNonce.slice(0, 100) : null;
      if (clientNonce) {
        const previous = await prisma.message.findFirst({ where: { channelId: channel.id, authorId: socket.userId, clientNonce }, include: { author: { select: { id: true, username: true, displayName: true, avatarUrl: true } }, bot: { select: { id: true, name: true, username: true, avatarUrl: true, bannerUrl: true } } } });
        if (previous) return ack({ ok: true, duplicate: true, message: previous });
      }
      const replyToId = typeof payload.replyToId === "string" ? payload.replyToId : null;
      if (replyToId) {
        const parent = await prisma.message.findFirst({ where: { id: replyToId, channelId: channel.id, deletedAt: null }, select: { id: true } });
        if (!parent) return ack({ ok: false, error: "Reply target not found in this channel" });
      }
      let message;
      try {
        message = await prisma.message.create({
          data: { channelId: channel.id, authorId: socket.userId, content, replyToId, clientNonce },
          include: { author: { select: { id: true, username: true, displayName: true, avatarUrl: true } }, bot: { select: { id: true, name: true, username: true, avatarUrl: true, bannerUrl: true } }, replyTo: { select: { id: true, content: true, authorId: true, createdAt: true } }, reactions: true }
        });
      } catch (error) {
        if (error.code !== "P2002" || !clientNonce) throw error;
        message = await prisma.message.findFirst({ where: { channelId: channel.id, authorId: socket.userId, clientNonce }, include: { author: { select: { id: true, username: true, displayName: true, avatarUrl: true } }, bot: { select: { id: true, name: true, username: true, avatarUrl: true, bannerUrl: true } } } });
        return ack({ ok: true, duplicate: true, message });
      }
      io.to(channel.id).emit("message:new", message);
      if (channel.serverId) botIo.to("server:" + channel.serverId).emit("message:new", message);
      ack({ ok: true, message, acknowledgedAt: new Date().toISOString() });
    } catch (error) {
      console.error("message:send error", error);
      ack({ ok: false, error: "Message could not be sent" });
    }
  });

  socket.on("channel:leave", async channelId => {
    if (typeof channelId !== "string") return;
    const channel = await prisma.channel.findUnique({ where: { id: channelId }, select: { type: true } }).catch(() => null);
    if (channel?.type === "VOICE" && joinedVoiceChannels.has(channelId)) {
      joinedVoiceChannels.delete(channelId);
      socket.to(channelId).emit("voice:participant-left", { channelId, userId: socket.userId });
    }
    socket.leave(channelId);
  });

  socket.on("voice:join", async channelId => {
    try {
      if (typeof channelId !== "string") return;
      const channel = await prisma.channel.findUnique({ where: { id: channelId }, include: { server: { include: { members: { where: { userId: socket.userId }, select: { id: true } } } } } });
      if (!channel || channel.type !== "VOICE" || !channel.server?.members?.length) return;
      const member = await prisma.serverMember.findUnique({ where: { serverId_userId: { serverId: channel.serverId, userId: socket.userId } } });
      if (!member) return;
      const isMuted = !!member.mutedAt && (!member.mutedUntil || member.mutedUntil > new Date());
      socket.join(`server:${channel.serverId}`);
      socket.join(channelId);
      joinedVoiceChannels.add(channelId);
      const peers = await io.in(channelId).fetchSockets();
      socket.emit("voice:peers", { channelId, peers: peers.filter(peer => peer.id !== socket.id).map(peer => ({ userId: peer.userId })) });
      socket.to(channelId).emit("voice:participant-joined", { channelId, userId: socket.userId, serverMuted: isMuted });
      socket.emit("voice:state", { channelId, serverMuted: isMuted, mutedUntil: isMuted ? member.mutedUntil : null });
    } catch (error) { console.error("voice:join error", error); }
  });

  socket.on("voice:leave", channelId => {
    if (typeof channelId !== "string" || !joinedVoiceChannels.has(channelId)) return;
    joinedVoiceChannels.delete(channelId);
    socket.leave(channelId);
    socket.to(channelId).emit("voice:participant-left", { channelId, userId: socket.userId });
  });

  // WebRTC signaling only. Audio/video media travels peer-to-peer or through a TURN/SFU service.
  for (const eventName of ["voice:offer", "voice:answer", "voice:ice-candidate"]) {
    socket.on(eventName, async payload => {
      if (!payload || typeof payload !== "object" || typeof payload.channelId !== "string" || !joinedVoiceChannels.has(payload.channelId)) return;
      const signal = payload.signal;
      if (!signal || typeof signal !== "object" || JSON.stringify(signal).length > 20000) return;
      socket.to(payload.channelId).emit(eventName, { channelId: payload.channelId, fromUserId: socket.userId, signal });
      const channel = await prisma.channel.findUnique({ where: { id: payload.channelId }, select: { serverId: true } });
      if (channel?.serverId) {
        const installs = await prisma.botInstall.findMany({ where: { serverId: channel.serverId }, select: { botId: true, permissions: true } });
        for (const install of installs) if (Array.isArray(install.permissions) && install.permissions.includes("JOIN_VOICE")) {
          botIo.to("bot-voice:" + channel.serverId + ":" + payload.channelId).emit(eventName, { channelId: payload.channelId, fromUserId: socket.userId, signal });
        }
      }
    });
  }

  // Stream events are WebRTC signaling only; the client still needs a media transport/SFU for production streaming.
  socket.on("stream:start", async payload => {
    if (!payload || typeof payload.channelId !== "string" || !joinedVoiceChannels.has(payload.channelId)) return;
    const streamId = typeof payload.streamId === "string" ? payload.streamId.slice(0, 100) : socket.id;
    socket.to(payload.channelId).emit("stream:started", { channelId: payload.channelId, streamId, userId: socket.userId, kind: payload.kind === "screen" ? "screen" : "camera" });
    const channel = await prisma.channel.findUnique({ where: { id: payload.channelId }, select: { serverId: true } });
    if (channel?.serverId) {
      const installs = await prisma.botInstall.findMany({ where: { serverId: channel.serverId }, select: { botId: true, permissions: true } });
      for (const install of installs) if (Array.isArray(install.permissions) && install.permissions.includes("STREAM")) {
        botIo.to("bot-stream:" + channel.serverId + ":" + payload.channelId).emit("stream:started", { channelId: payload.channelId, streamId, userId: socket.userId, kind: payload.kind === "screen" ? "screen" : "camera" });
      }
    }
  });
  socket.on("stream:signal", async payload => {
    if (!payload || typeof payload.channelId !== "string" || !joinedVoiceChannels.has(payload.channelId) || !payload.signal || JSON.stringify(payload.signal).length > 50000) return;
    socket.to(payload.channelId).emit("stream:signal", { channelId: payload.channelId, fromUserId: socket.userId, signal: payload.signal });
    const channel = await prisma.channel.findUnique({ where: { id: payload.channelId }, select: { serverId: true } });
    if (channel?.serverId) {
      const installs = await prisma.botInstall.findMany({ where: { serverId: channel.serverId }, select: { botId: true, permissions: true } });
      for (const install of installs) if (Array.isArray(install.permissions) && install.permissions.includes("STREAM")) {
        botIo.to("bot-stream:" + channel.serverId + ":" + payload.channelId).emit("stream:signal", { channelId: payload.channelId, fromUserId: socket.userId, signal: payload.signal });
      }
    }
  });
  socket.on("stream:stop", payload => {
    if (!payload || typeof payload.channelId !== "string" || !joinedVoiceChannels.has(payload.channelId)) return;
    socket.to(payload.channelId).emit("stream:stopped", { channelId: payload.channelId, streamId: payload.streamId || null, userId: socket.userId });
  });

  socket.on("disconnect", () => {
    for (const channelId of joinedVoiceChannels) socket.to(channelId).emit("voice:participant-left", { channelId, userId: socket.userId });
    joinedVoiceChannels.clear();
    const remaining = Math.max(0, (activeUserSockets.get(socket.userId) || 1) - 1);
    if (remaining === 0) {
      activeUserSockets.delete(socket.userId);
      prisma.user.findUnique({ where: { id: socket.userId }, select: { status: true } }).then(async current => {
        const status = current?.status === "INVISIBLE" ? "INVISIBLE" : "OFFLINE";
        const user = await prisma.user.update({ where: { id: socket.userId }, data: { lastSeenAt: new Date(), status } });
        io.to("presence:" + socket.userId).emit("presence:update", { userId: socket.userId, status: status === "INVISIBLE" ? "OFFLINE" : status, lastSeenAt: user.lastSeenAt });
      }).catch(() => {});
    } else activeUserSockets.set(socket.userId, remaining);
  });
});

const port = Number(process.env.PORT || 3000);
async function start() {
  if (!process.env.DATABASE_URL || !process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) throw new Error("DATABASE_URL and a JWT_SECRET of at least 32 characters are required. Check env.json.");
  await prisma.$connect();
  server.listen(port, () => { console.log(`${process.env.APP_NAME || "AVENIX"} API listening on ${port}`); cleanupExpiredMedia(); cleanupExpiredStoriesAndNotes(); setInterval(cleanupExpiredMedia, Number(process.env.MEDIA_CLEANUP_INTERVAL_MINUTES || 15) * 60 * 1000).unref(); setInterval(cleanupExpiredStoriesAndNotes, 5 * 60 * 1000).unref(); });
}
async function shutdown() {
  server.close(async () => { await prisma.$disconnect(); process.exit(0); });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
start().catch(err => {
  console.error("Startup error:", err.message || err);
  if (err.code === "P1001") {
    console.error("Prisma cannot reach the database host. This happens before table/schema checks; it is not a missing MediaAsset table error.");
    console.error("Run: npm run db:diagnose. Verify DATABASE_URL in env.json and that ENV_FILE_PRECEDENCE is true.");
    console.error("Do not paste DATABASE_URL or passwords into chat or screenshots.");
  }
  process.exit(1);
});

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

io.on("connection", socket => {
  const joinedVoiceChannels = new Set();

  socket.on("server:join", async serverId => {
    if (typeof serverId !== "string") return;
    const membership = await prisma.serverMember.findUnique({ where: { serverId_userId: { serverId, userId: socket.userId } }, select: { id: true } }).catch(() => null);
    if (membership) socket.join(`server:${serverId}`);
  });

  socket.on("server:leave", serverId => {
    if (typeof serverId === "string") socket.leave(`server:${serverId}`);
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
    });
  }

  // Stream events are WebRTC signaling only; the client still needs a media transport/SFU for production streaming.
  socket.on("stream:start", payload => {
    if (!payload || typeof payload.channelId !== "string" || !joinedVoiceChannels.has(payload.channelId)) return;
    const streamId = typeof payload.streamId === "string" ? payload.streamId.slice(0, 100) : socket.id;
    socket.to(payload.channelId).emit("stream:started", { channelId: payload.channelId, streamId, userId: socket.userId, kind: payload.kind === "screen" ? "screen" : "camera" });
  });
  socket.on("stream:signal", payload => {
    if (!payload || typeof payload.channelId !== "string" || !joinedVoiceChannels.has(payload.channelId) || !payload.signal || JSON.stringify(payload.signal).length > 50000) return;
    socket.to(payload.channelId).emit("stream:signal", { channelId: payload.channelId, fromUserId: socket.userId, signal: payload.signal });
  });
  socket.on("stream:stop", payload => {
    if (!payload || typeof payload.channelId !== "string" || !joinedVoiceChannels.has(payload.channelId)) return;
    socket.to(payload.channelId).emit("stream:stopped", { channelId: payload.channelId, streamId: payload.streamId || null, userId: socket.userId });
  });

  socket.on("disconnect", () => {
    for (const channelId of joinedVoiceChannels) socket.to(channelId).emit("voice:participant-left", { channelId, userId: socket.userId });
    joinedVoiceChannels.clear();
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

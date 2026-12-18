require("./config/env");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const authRoutes = require("./routes/auth");
const userRoutes = require("./routes/users");
const serverRoutes = require("./routes/servers");
const messageRoutes = require("./routes/messages");
const friendRoutes = require("./routes/friends");
const notificationRoutes = require("./routes/notifications");
const reportRoutes = require("./routes/reports");
const dmRoutes = require("./routes/dm");
const privacyRoutes = require("./routes/privacy");
const mediaRoutes = require("./routes/media");
const noteRoutes = require("./routes/notes");
const storyRoutes = require("./routes/stories");
const botRoutes = require("./routes/bots");
const callRoutes = require("./routes/calls");
const path = require("path");
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: "cross-origin" } }));
const logLevels = { error: 0, warn: 1, info: 2, debug: 3 };
const configuredLogLevel = String(process.env.LOG_LEVEL || "info").toLowerCase();
const logThreshold = logLevels[configuredLogLevel] ?? logLevels.info;
app.use((req, res, next) => {
  const startedAt = Date.now();
  res.on("finish", () => {
    if (logThreshold >= logLevels.info) {
      console.log(`${new Date().toISOString()} ${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - startedAt}ms`);
    }
  });
  next();
});
const origins = (process.env.CLIENT_ORIGIN || "http://localhost:3000").split(",").map(x => x.trim()).filter(Boolean);
app.use(cors({ origin: origins.length ? (origin, cb) => {
  if (!origin || origins.includes("*") || origins.includes(origin)) return cb(null, true);
  return cb(new Error("Origin not allowed by CORS"));
} : false, credentials: true }));
app.use(express.json({ limit: process.env.MAX_JSON_BODY_SIZE || "128kb" }));
app.use("/media", express.static(path.resolve(process.env.MEDIA_DIR || path.join(process.cwd(), "storage", "media")), { fallthrough: false, maxAge: "1h", immutable: false }));
app.use(rateLimit({ windowMs: Number(process.env.RATE_LIMIT_WINDOW_MINUTES || 15) * 60 * 1000, limit: Number(process.env.RATE_LIMIT_MAX_REQUESTS || 240), standardHeaders: true, legacyHeaders: false }));
app.use("/api/auth", rateLimit({ windowMs: Number(process.env.RATE_LIMIT_WINDOW_MINUTES || 15) * 60 * 1000, limit: Number(process.env.AUTH_RATE_LIMIT_MAX_REQUESTS || 25), standardHeaders: true, legacyHeaders: false }));

app.get("/api/health", async (_req, res) => {
  try {
    const prisma = require("./config/prisma");
    await prisma.$queryRaw`SELECT 1`;
    res.json({ ok: true, service: `${process.env.APP_NAME || "AVENIX"}-api`, version: require("../package.json").version, database: "connected", timestamp: new Date().toISOString() });
  } catch {
    res.status(503).json({ ok: false, service: `${process.env.APP_NAME || "AVENIX"}-api`, database: "unavailable" });
  }
});
app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
app.use("/api/servers", serverRoutes);
app.use("/api/channels", messageRoutes);
app.use("/api/friends", friendRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/reports", reportRoutes);
app.use("/api/dm", dmRoutes);
app.use("/api/privacy", privacyRoutes);
app.use("/api/media", mediaRoutes);
app.use("/api/notes", noteRoutes);
app.use("/api/stories", storyRoutes);
app.use("/api/bots", botRoutes);
app.use("/api/calls", callRoutes);
app.get("/api", (_req, res) => res.json({ name: process.env.APP_NAME || "AVENIX", version: require("../package.json").version, docs: "/api/docs", health: "/api/health" }));
app.get("/api/docs", (_req, res) => res.json({
  name: process.env.APP_NAME || "AVENIX",
  version: require("../package.json").version,
  authentication: "Bearer JWT required except registration, OTP verification, login, resend and health endpoints.",
  voice: "VOICE channels use Socket.IO for WebRTC signaling only. Configure WebRTC in the client and STUN/TURN infrastructure for real audio/video media. Live stream signaling events: stream:start, stream:signal, stream:stop; production streaming requires an SFU/media server.",
  endpoints: {
    auth: ["POST /api/auth/register", "POST /api/auth/verify-email", "POST /api/auth/resend-otp", "POST /api/auth/login", "POST /api/auth/verify-login-otp", "POST /api/auth/resend-login-otp", "POST /api/auth/forgot-password", "POST /api/auth/resend-forgot-password-otp", "POST /api/auth/reset-password", "POST /api/auth/request-account-deletion (Bearer)", "POST /api/auth/resend-account-deletion-otp (Bearer)", "POST /api/auth/confirm-account-deletion (Bearer)", "GET /api/auth/me", "POST /api/auth/logout"],
    users: ["GET /api/users/search?q=...", "PATCH /api/users/me", "GET /api/users/:id/cosmetics"],
    privacy: ["GET /api/privacy/blocks", "POST /api/privacy/blocks/:userId", "DELETE /api/privacy/blocks/:userId", "GET /api/privacy/bookmarks", "POST /api/privacy/bookmarks/:messageId", "DELETE /api/privacy/bookmarks/:messageId"],
    messaging: ["Socket.IO message:send with acknowledgement (channelId, content, clientNonce, optional replyToId)", "GET /api/channels/:channelId", "POST /api/channels/:channelId (supports replyToId)", "PATCH /api/channels/:messageId (edit)", "DELETE /api/channels/:messageId (unsend)", "POST /api/channels/:messageId/reactions", "DELETE /api/channels/:messageId/reactions/:emoji", "POST /api/channels/:messageId/bump", "GET /api/channels/:channelId/bumped", "GET /api/channels/:channelId/pinned", "POST /api/channels/:messageId/pin", "DELETE /api/channels/:messageId/pin", "POST /api/channels/:channelId/read", "GET /api/channels/:channelId/read-states"],
    directMessages: ["GET /api/dm", "POST /api/dm", "GET /api/dm/:channelId", "GET /api/dm/:channelId/theme", "PUT /api/dm/:channelId/theme"],
    calls: ["POST /api/calls/dm/:channelId/token (LiveKit DM voice/video)", "POST /api/calls/server/:channelId/token (LiveKit server voice/video)"],
    realtime: ["Socket.IO presence:watch (authorized friend/shared-server subscriptions)", "Socket.IO presence:update", "Socket.IO call:invite / call:incoming / call:respond / call:response / call:end", "POST /api/channels/:channelId/read and GET /api/channels/:channelId/read-states (seen-through cursor)"],
    servers: ["POST /api/servers", "GET /api/servers", "GET /api/servers/:id", "PATCH /api/servers/:id", "DELETE /api/servers/:id", "POST /api/servers/:id/join", "POST /api/servers/:id/leave", "POST /api/servers/:id/invites", "POST /api/servers/invite/:code/join", "GET /api/servers/:id/members", "POST /api/servers/:id/channels (TEXT or VOICE)", "PATCH /api/servers/:id/channels/:channelId", "DELETE /api/servers/:id/channels/:channelId", "POST /api/servers/:id/members/:userId/mute", "DELETE /api/servers/:id/members/:userId/mute"],
    friends: ["POST /api/friends/request/:userId", "GET /api/friends/requests", "POST /api/friends/accept/:requestId", "POST /api/friends/reject/:requestId", "GET /api/friends", "DELETE /api/friends/:userId"],
    notifications: ["GET /api/notifications", "PATCH /api/notifications/:id/read", "POST /api/notifications/read-all", "DELETE /api/notifications/:id"],
    reports: ["POST /api/reports"],
    media: ["POST /api/media/upload (multipart: file, purpose, optional channelId/serverId/expiresInSeconds)", "DELETE /api/media/:id"],
    notes: ["GET /api/notes", "PUT /api/notes/me", "PATCH /api/notes/me", "DELETE /api/notes/me (24-hour expiry)"],
    stories: ["GET /api/stories", "POST /api/stories", "PATCH /api/stories/:id", "DELETE /api/stories/:id (24-hour expiry)"],
    bots: ["GET /api/bots/developer-docs", "POST /api/bots", "GET /api/bots", "PATCH /api/bots/:botId", "POST /api/bots/:botId/token/regenerate", "POST /api/bots/:botId/install-link", "GET /api/bots/install/:code/servers", "POST /api/bots/install/:code", "DELETE /api/bots/:botId/servers/:serverId", "Bot API: /api/bots/v1/* (Authorization: Bot avenix_bot-token--...)", "Bot API: GET /api/bots/v1/servers/:serverId/channels", "Bot API: GET /api/bots/v1/servers/:serverId/channels/:channelId/messages", "Bot API: POST /api/bots/v1/servers/:serverId/channels/:channelId/messages", "Bot API: POST /api/bots/v1/servers/:serverId/channels/:channelId/messages/:messageId/reply", "Bot API: POST/DELETE /api/bots/v1/servers/:serverId/channels/:channelId/messages/:messageId/reactions", "Bot API: POST /api/bots/v1/servers/:serverId/channels", "Bot API: POST /api/bots/v1/servers/:serverId/members/:userId", "Bot API: DELETE /api/bots/v1/servers/:serverId/members/:userId", "Bot API: POST /api/bots/v1/servers"],
  }
}));
app.use(/^\/api\//, (_req, res) => res.status(404).json({ error: "API route not found" }));
app.use((err, _req, res, _next) => {
  if (err.status && err.status >= 400 && err.status < 600) return res.status(err.status).json({ error: err.message || "Request failed" });
  if (err.name === "ZodError") return res.status(400).json({ error: "Invalid request data", details: err.issues });
  if (err.message === "Origin not allowed by CORS") return res.status(403).json({ error: "Origin not allowed" });
  if (err.code === "P2025") return res.status(404).json({ error: "Requested record not found" });
  if (err.code === "P2002") return res.status(409).json({ error: "A record with this value already exists" });
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});
module.exports = app;

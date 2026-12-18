const jwt = require("jsonwebtoken");
function createAvenixSfuToken({ identity, name, room, canPublish = true, metadata = {} }) {
  const secret = process.env.AVENIX_SFU_JWT_SECRET;
  const url = String(process.env.AVENIX_SFU_URL || "").replace(/\/$/, "");
  if (!secret || secret.length < 32 || !url) { const error = new Error("AVENIX SFU is not configured. Set AVENIX_SFU_URL and AVENIX_SFU_JWT_SECRET (32+ characters)."); error.status = 503; throw error; }
  const configuredTtl = Number(process.env.AVENIX_SFU_TOKEN_TTL_SECONDS || 900);
  const ttl = Number.isFinite(configuredTtl) ? Math.min(Math.max(Math.floor(configuredTtl), 60), 1800) : 900;
  const token = jwt.sign({ room: String(room), name: String(name || identity).slice(0, 80), canPublish: Boolean(canPublish), metadata, tokenType: "media" }, secret, { algorithm: "HS256", issuer: "avenix-api", audience: "avenix-sfu", subject: String(identity), expiresIn: ttl });
  return { token, sfuUrl: url, signalingUrl: url.replace(/^http:/, "ws:").replace(/^https:/, "wss:") + "/v1/rooms/" + encodeURIComponent(room) + "/ws", room, identity: String(identity), expiresInSeconds: ttl, transport: "webrtc" };
}
module.exports = { createAvenixSfuToken };

const jwt = require("jsonwebtoken");

function createLiveKitToken({ identity, name, room, canPublish = true, metadata = {} }) {
  const apiKey = process.env.LIVEKIT_API_KEY;
  const apiSecret = process.env.LIVEKIT_API_SECRET;
  const url = process.env.LIVEKIT_URL;
  if (!apiKey || !apiSecret || !url) {
    const error = new Error("LiveKit is not configured. Set LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET.");
    error.status = 503;
    throw error;
  }
  const configuredTtl = Number(process.env.LIVEKIT_TOKEN_TTL_SECONDS || 3600);
  const ttl = Number.isFinite(configuredTtl) ? Math.min(Math.max(Math.floor(configuredTtl), 60), 3600) : 3600;
  const now = Math.floor(Date.now() / 1000);
  const token = jwt.sign({
    name: String(name || identity).slice(0, 80),
    nbf: now - 5,
    video: {
      roomJoin: true,
      room: String(room),
      canPublish: Boolean(canPublish),
      canSubscribe: true,
      canPublishData: true
    },
    metadata: JSON.stringify(metadata)
  }, apiSecret, {
    algorithm: "HS256",
    issuer: apiKey,
    subject: String(identity),
    expiresIn: ttl
  });
  return { token, url, room, expiresInSeconds: ttl };
}

module.exports = { createLiveKitToken };

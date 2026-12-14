const crypto = require("crypto");
const prisma = require("../config/prisma");
async function botAuth(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const raw = header.startsWith("Bot ") ? header.slice(4) : header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!raw.startsWith("avenix_bot-token--")) return res.status(401).json({ error: "Bot token required" });
    const tokenHash = crypto.createHash("sha256").update(raw).digest("hex");
    const token = await prisma.botToken.findUnique({ where: { tokenHash }, include: { bot: { include: { installs: true } } } });
    if (!token || token.revokedAt || !token.bot.isActive) return res.status(401).json({ error: "Invalid or revoked bot token" });
    req.bot = token.bot;
    req.botTokenId = token.id;
    prisma.botToken.update({ where: { id: token.id }, data: { lastUsedAt: new Date() } }).catch(() => {});
    next();
  } catch {
    return res.status(401).json({ error: "Invalid bot token" });
  }
}
module.exports = { botAuth };

require("../config/env");
const jwt = require("jsonwebtoken");
const prisma = require("../config/prisma");

async function auth(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: "Authentication required" });
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true, username: true, email: true, role: true, isActive: true }
    });
    if (!user || !user.isActive) return res.status(401).json({ error: "Account unavailable" });
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

function adminOnly(req, res, next) {
  const configuredAdmin = (process.env.ADMIN_EMAIL || "").toLowerCase();
  if (req.user?.role === "ADMIN" || (configuredAdmin && req.user?.email.toLowerCase() === configuredAdmin)) {
    return next();
  }
  return res.status(403).json({ error: "Admin access required" });
}

module.exports = { auth, adminOnly };

const router = require("express").Router();
const prisma = require("../config/prisma");
const { auth } = require("../middleware/auth");
const asyncHandler = require("../utils/asyncHandler");

router.use(auth);

router.patch("/me", asyncHandler(async (req, res) => {
  const allowed = ["displayName", "bio", "avatarUrl", "bannerUrl", "customStatus", "status"];
  const data = {};
  for (const key of allowed) if (req.body[key] !== undefined) data[key] = req.body[key];
  if (data.displayName && data.displayName.length > 50) return res.status(400).json({ error: "Display name too long" });
  if (data.bio && data.bio.length > 500) return res.status(400).json({ error: "Bio too long" });
  if (data.customStatus && data.customStatus.length > 120) return res.status(400).json({ error: "Custom status too long" });
  if (data.status && !["ONLINE", "IDLE", "DND", "INVISIBLE"].includes(data.status)) return res.status(400).json({ error: "Invalid presence status" });
  const user = await prisma.user.update({
    where: { id: req.user.id }, data,
    select: { id: true, username: true, displayName: true, bio: true, avatarUrl: true, bannerUrl: true, customStatus: true, status: true }
  });
  if (req.app.get("io")) req.app.get("io").to("presence:" + user.id).emit("presence:update", { userId: user.id, status: user.status === "INVISIBLE" ? "OFFLINE" : user.status, customStatus: user.customStatus, avatarUrl: user.avatarUrl, displayName: user.displayName });
  res.json({ user });
}));

router.get("/search", asyncHandler(async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 40);
  if (q.length < 2) return res.json({ users: [] });
  const users = await prisma.user.findMany({
    where: { isActive: true, OR: [
      { username: { contains: q, mode: "insensitive" } },
      { displayName: { contains: q, mode: "insensitive" } }
    ]},
    select: { id: true, username: true, displayName: true, avatarUrl: true },
    take: 20
  });
  res.json({ users });
}));

router.get("/:id/cosmetics", asyncHandler(async (req, res) => {
  const items = await prisma.cosmeticAssignment.findMany({
    where: { userId: req.params.id, asset: { isActive: true } },
    include: { asset: true }
  });
  res.json({ cosmetics: items.map(x => x.asset) });
}));

module.exports = router;

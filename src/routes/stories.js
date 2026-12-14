const router = require("express").Router();
const prisma = require("../config/prisma");
const { auth } = require("../middleware/auth");
const asyncHandler = require("../utils/asyncHandler");
router.use(auth);
const TTL = 24 * 60 * 60 * 1000;
const mediaTypes = new Set(["IMAGE", "VIDEO", "GIF"]);

router.get("/", asyncHandler(async (req, res) => {
  const stories = await prisma.story.findMany({
    where: { expiresAt: { gt: new Date() } },
    include: { user: { select: { id: true, username: true, displayName: true, avatarUrl: true } } },
    orderBy: { createdAt: "desc" },
    take: 300
  });
  res.json({ stories });
}));
router.post("/", asyncHandler(async (req, res) => {
  const mediaUrl = String(req.body.mediaUrl || "").trim();
  const mediaType = String(req.body.mediaType || "IMAGE").toUpperCase();
  const caption = req.body.caption == null ? null : String(req.body.caption).trim();
  if (!/^https:\/\//i.test(mediaUrl) || mediaUrl.length > 2048) return res.status(400).json({ error: "mediaUrl must be a valid HTTPS URL" });
  if (!mediaTypes.has(mediaType)) return res.status(400).json({ error: "mediaType must be IMAGE, VIDEO or GIF" });
  if (caption && caption.length > 500) return res.status(400).json({ error: "Caption must be 500 characters or less" });
  const story = await prisma.story.create({ data: { userId: req.user.id, mediaUrl, mediaType, caption, expiresAt: new Date(Date.now() + TTL) }, include: { user: { select: { id: true, username: true, displayName: true, avatarUrl: true } } } });
  req.app.get("io").emit("story:created", { story });
  res.status(201).json({ story });
}));
router.patch("/:id", asyncHandler(async (req, res) => {
  const story = await prisma.story.findUnique({ where: { id: req.params.id } });
  if (!story || story.userId !== req.user.id || story.expiresAt <= new Date()) return res.status(404).json({ error: "Story not found" });
  const data = {};
  if (req.body.caption !== undefined) {
    data.caption = req.body.caption == null ? null : String(req.body.caption).trim();
    if (data.caption && data.caption.length > 500) return res.status(400).json({ error: "Caption must be 500 characters or less" });
  }
  if (req.body.mediaUrl !== undefined) {
    data.mediaUrl = String(req.body.mediaUrl).trim();
    if (!/^https:\/\//i.test(data.mediaUrl) || data.mediaUrl.length > 2048) return res.status(400).json({ error: "mediaUrl must be a valid HTTPS URL" });
  }
  if (req.body.mediaType !== undefined) {
    data.mediaType = String(req.body.mediaType).toUpperCase();
    if (!mediaTypes.has(data.mediaType)) return res.status(400).json({ error: "Invalid mediaType" });
  }
  const updated = await prisma.story.update({ where: { id: story.id }, data });
  req.app.get("io").emit("story:updated", { story: updated });
  res.json({ story: updated });
}));
router.delete("/:id", asyncHandler(async (req, res) => {
  const story = await prisma.story.findUnique({ where: { id: req.params.id } });
  if (!story || story.userId !== req.user.id) return res.status(404).json({ error: "Story not found" });
  await prisma.story.delete({ where: { id: story.id } });
  req.app.get("io").emit("story:deleted", { storyId: story.id, userId: req.user.id });
  res.json({ success: true });
}));
module.exports = router;

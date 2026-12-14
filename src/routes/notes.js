const router = require("express").Router();
const prisma = require("../config/prisma");
const { auth } = require("../middleware/auth");
const asyncHandler = require("../utils/asyncHandler");
router.use(auth);
const TTL = 24 * 60 * 60 * 1000;

router.get("/", asyncHandler(async (req, res) => {
  const notes = await prisma.note.findMany({
    where: { expiresAt: { gt: new Date() } },
    include: { user: { select: { id: true, username: true, displayName: true, avatarUrl: true } } },
    orderBy: { updatedAt: "desc" },
    take: 200
  });
  res.json({ notes });
}));
router.put("/me", asyncHandler(async (req, res) => {
  const content = String(req.body.content || "").trim();
  if (!content || content.length > 280) return res.status(400).json({ error: "Note must contain 1-280 characters" });
  const now = new Date();
  const note = await prisma.note.upsert({
    where: { userId: req.user.id },
    create: { userId: req.user.id, content, expiresAt: new Date(now.getTime() + TTL) },
    update: { content, expiresAt: new Date(now.getTime() + TTL) }
  });
  req.app.get("io").emit("note:updated", { note: { ...note, user: { id: req.user.id, username: req.user.username } } });
  res.json({ note });
}));
router.patch("/me", asyncHandler(async (req, res) => {
  const content = String(req.body.content || "").trim();
  if (!content || content.length > 280) return res.status(400).json({ error: "Note must contain 1-280 characters" });
  const current = await prisma.note.findUnique({ where: { userId: req.user.id } });
  if (!current || current.expiresAt <= new Date()) return res.status(404).json({ error: "Active note not found; use PUT to create one" });
  const note = await prisma.note.update({ where: { userId: req.user.id }, data: { content } });
  req.app.get("io").emit("note:updated", { note });
  res.json({ note });
}));
router.delete("/me", asyncHandler(async (req, res) => {
  const existing = await prisma.note.findUnique({ where: { userId: req.user.id } });
  if (!existing) return res.status(404).json({ error: "Note not found" });
  await prisma.note.delete({ where: { userId: req.user.id } });
  req.app.get("io").emit("note:deleted", { userId: req.user.id, noteId: existing.id });
  res.json({ success: true });
}));
module.exports = router;

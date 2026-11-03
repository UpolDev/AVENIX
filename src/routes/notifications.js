const router = require("express").Router();
const prisma = require("../config/prisma");
const { auth } = require("../middleware/auth");
const asyncHandler = require("../utils/asyncHandler");
router.use(auth);

router.get("/", asyncHandler(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);
  const cursor = typeof req.query.before === "string" ? req.query.before : undefined;
  const notifications = await prisma.notification.findMany({
    where: { userId: req.user.id }, take: limit,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    orderBy: { createdAt: "desc" }
  });
  const unreadCount = await prisma.notification.count({ where: { userId: req.user.id, isRead: false } });
  res.json({ notifications, unreadCount, nextCursor: notifications.length ? notifications[notifications.length - 1].id : null });
}));

router.patch("/:id/read", asyncHandler(async (req, res) => {
  const result = await prisma.notification.updateMany({ where: { id: req.params.id, userId: req.user.id }, data: { isRead: true } });
  if (!result.count) return res.status(404).json({ error: "Notification not found" });
  res.json({ success: true });
}));

router.post("/read-all", asyncHandler(async (req, res) => {
  const result = await prisma.notification.updateMany({ where: { userId: req.user.id, isRead: false }, data: { isRead: true } });
  res.json({ success: true, updated: result.count });
}));

router.delete("/:id", asyncHandler(async (req, res) => {
  const result = await prisma.notification.deleteMany({ where: { id: req.params.id, userId: req.user.id } });
  if (!result.count) return res.status(404).json({ error: "Notification not found" });
  res.json({ success: true });
}));
module.exports = router;

const router = require("express").Router();
const prisma = require("../config/prisma");
const { auth } = require("../middleware/auth");
const asyncHandler = require("../utils/asyncHandler");
router.use(auth);

router.post("/request/:userId", asyncHandler(async (req, res) => {
  const receiverId = req.params.userId;
  if (receiverId === req.user.id) return res.status(400).json({ error: "Cannot friend yourself" });
  const receiver = await prisma.user.findUnique({ where: { id: receiverId } });
  if (!receiver || !receiver.isActive) return res.status(404).json({ error: "User not found" });
  const block = await prisma.userBlock.findFirst({ where: { OR: [
    { blockerId: req.user.id, blockedId: receiverId },
    { blockerId: receiverId, blockedId: req.user.id }
  ] }, select: { id: true } });
  if (block) return res.status(403).json({ error: "Friend requests are unavailable between these accounts." });
  const [existingFriend, existingRequest] = await Promise.all([
    prisma.friendship.findFirst({ where: { OR: [{ userAId: req.user.id, userBId: receiverId }, { userAId: receiverId, userBId: req.user.id }] } }),
    prisma.friendRequest.findFirst({ where: { OR: [{ senderId: req.user.id, receiverId }, { senderId: receiverId, receiverId: req.user.id }], status: "PENDING" } })
  ]);
  if (existingFriend || existingRequest) return res.status(409).json({ error: "Friendship or pending request already exists" });
  const request = await prisma.friendRequest.create({ data: { senderId: req.user.id, receiverId } });
  await prisma.notification.create({ data: { userId: receiverId, type: "FRIEND_REQUEST", content: `@${req.user.username} sent you a friend request.` } });
  res.status(201).json({ request });
}));

router.get("/requests", asyncHandler(async (req, res) => {
  const requests = await prisma.friendRequest.findMany({
    where: { receiverId: req.user.id, status: "PENDING" },
    include: { sender: { select: { id: true, username: true, displayName: true, avatarUrl: true } } }
  });
  res.json({ requests });
}));

router.post("/accept/:requestId", asyncHandler(async (req, res) => {
  const request = await prisma.friendRequest.findUnique({ where: { id: req.params.requestId } });
  if (!request || request.receiverId !== req.user.id || request.status !== "PENDING") return res.status(404).json({ error: "Request not found" });
  const [a, b] = [request.senderId, request.receiverId].sort();
  const result = await prisma.$transaction([
    prisma.friendRequest.update({ where: { id: request.id }, data: { status: "ACCEPTED" } }),
    prisma.friendship.create({ data: { userAId: a, userBId: b } })
  ]);
  await prisma.notification.create({ data: { userId: request.senderId, type: "FRIEND_ACCEPTED", content: `@${req.user.username} accepted your friend request.` } });
  res.json({ success: true });
}));

router.get("/", asyncHandler(async (req, res) => {
  const friends = await prisma.friendship.findMany({
    where: { OR: [{ userAId: req.user.id }, { userBId: req.user.id }] },
    include: { userA: { select: { id: true, username: true, displayName: true, avatarUrl: true } }, userB: { select: { id: true, username: true, displayName: true, avatarUrl: true } } }
  });
  res.json({ friends: friends.map(f => f.userAId === req.user.id ? f.userB : f.userA) });
}));


router.post("/reject/:requestId", asyncHandler(async (req, res) => {
  const result = await prisma.friendRequest.updateMany({ where: { id: req.params.requestId, receiverId: req.user.id, status: "PENDING" }, data: { status: "REJECTED" } });
  if (!result.count) return res.status(404).json({ error: "Friend request not found" });
  res.json({ success: true });
}));

router.delete("/:userId", asyncHandler(async (req, res) => {
  const [userAId, userBId] = [req.user.id, req.params.userId].sort();
  const result = await prisma.friendship.deleteMany({ where: { userAId, userBId } });
  if (!result.count) return res.status(404).json({ error: "Friendship not found" });
  res.json({ success: true });
}));

module.exports = router;

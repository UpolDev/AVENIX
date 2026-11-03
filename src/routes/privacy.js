const router = require('express').Router();
const prisma = require('../config/prisma');
const { auth } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
router.use(auth);

router.get('/blocks', asyncHandler(async (req, res) => {
  const rows = await prisma.userBlock.findMany({
    where: { blockerId: req.user.id },
    orderBy: { createdAt: 'desc' },
    include: { blocked: { select: { id: true, username: true, displayName: true, avatarUrl: true } } }
  });
  res.json({ blockedUsers: rows.map(row => ({ ...row.blocked, blockedAt: row.createdAt })) });
}));

router.post('/blocks/:userId', asyncHandler(async (req, res) => {
  const blockedId = req.params.userId;
  if (blockedId === req.user.id) return res.status(400).json({ error: 'You cannot block yourself.' });
  const target = await prisma.user.findFirst({ where: { id: blockedId, isActive: true }, select: { id: true } });
  if (!target) return res.status(404).json({ error: 'User not found.' });
  await prisma.userBlock.upsert({
    where: { blockerId_blockedId: { blockerId: req.user.id, blockedId } },
    create: { blockerId: req.user.id, blockedId },
    update: {}
  });
  await prisma.friendship.deleteMany({ where: { OR: [{ userAId: req.user.id, userBId: blockedId }, { userAId: blockedId, userBId: req.user.id }] } });
  await prisma.friendRequest.deleteMany({ where: { OR: [{ senderId: req.user.id, receiverId: blockedId }, { senderId: blockedId, receiverId: req.user.id }] } });
  res.status(201).json({ success: true, message: 'User blocked.' });
}));

router.delete('/blocks/:userId', asyncHandler(async (req, res) => {
  const result = await prisma.userBlock.deleteMany({ where: { blockerId: req.user.id, blockedId: req.params.userId } });
  if (!result.count) return res.status(404).json({ error: 'Blocked user not found.' });
  res.json({ success: true, message: 'User unblocked.' });
}));

router.get('/bookmarks', asyncHandler(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);
  const before = typeof req.query.before === 'string' ? req.query.before : undefined;
  const rows = await prisma.messageBookmark.findMany({
    where: { userId: req.user.id, message: { deletedAt: null } },
    take: limit,
    ...(before ? { cursor: { id: before }, skip: 1 } : {}),
    orderBy: { createdAt: 'desc' },
    include: { message: { include: { author: { select: { id: true, username: true, displayName: true, avatarUrl: true } }, channel: { select: { id: true, name: true, type: true, serverId: true } } } } }
  });
  res.json({ bookmarks: rows, nextCursor: rows.length ? rows[rows.length - 1].id : null });
}));

router.post('/bookmarks/:messageId', asyncHandler(async (req, res) => {
  const message = await prisma.message.findFirst({
    where: { id: req.params.messageId, deletedAt: null },
    include: {
      channel: {
        include: {
          participants: { where: { userId: req.user.id }, select: { id: true } },
          server: { include: { members: { where: { userId: req.user.id }, select: { id: true } } } }
        }
      }
    }
  });
  if (!message) return res.status(404).json({ error: 'Message not found.' });
  const isDm = ['DM', 'GROUP_DM'].includes(message.channel.type);
  const allowed = isDm ? message.channel.participants.length > 0 : message.channel.server?.members.length > 0;
  if (!allowed) return res.status(403).json({ error: 'Channel access denied.' });
  await prisma.messageBookmark.upsert({
    where: { userId_messageId: { userId: req.user.id, messageId: message.id } },
    create: { userId: req.user.id, messageId: message.id }, update: {}
  });
  res.status(201).json({ success: true, bookmarked: true });
}));

router.delete('/bookmarks/:messageId', asyncHandler(async (req, res) => {
  const result = await prisma.messageBookmark.deleteMany({ where: { userId: req.user.id, messageId: req.params.messageId } });
  if (!result.count) return res.status(404).json({ error: 'Bookmark not found.' });
  res.json({ success: true, bookmarked: false });
}));

module.exports = router;

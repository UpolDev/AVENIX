const router = require("express").Router();
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const prisma = require("../config/prisma");
const { auth } = require("../middleware/auth");
const asyncHandler = require("../utils/asyncHandler");

const mediaDir = path.resolve(process.env.MEDIA_DIR || path.join(process.cwd(), "storage", "media"));
fs.mkdirSync(mediaDir, { recursive: true });
const allowed = new Map([
  ["audio/webm", "webm"], ["audio/ogg", "ogg"], ["audio/mpeg", "mp3"], ["audio/mp4", "m4a"], ["audio/aac", "aac"],
  ["video/mp4", "mp4"], ["video/webm", "webm"], ["image/jpeg", "jpg"], ["image/png", "png"], ["image/webp", "webp"], ["image/gif", "gif"]
]);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: Number(process.env.MEDIA_MAX_FILE_BYTES || 26214400), files: 1 }, fileFilter: (_req, file, cb) => allowed.has(file.mimetype) ? cb(null, true) : cb(new Error("Unsupported media type")) });

async function canAccessChannel(channelId, userId) {
  const channel = await prisma.channel.findUnique({ where: { id: channelId }, include: { server: { include: { members: { where: { userId }, select: { id: true } } } }, participants: { where: { userId }, select: { id: true } } } });
  if (!channel) return false;
  if (["DM", "GROUP_DM"].includes(channel.type)) return channel.participants.length > 0;
  return !!channel.server && channel.server.members.length > 0;
}

router.use(auth);
router.post("/upload", upload.single("file"), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Attach a file using multipart field 'file'" });
  const purpose = String(req.body.purpose || "chat").toLowerCase();
  const mime = req.file.mimetype;
  const isImage = mime.startsWith("image/");
  const isAudio = mime.startsWith("audio/");
  const isVideo = mime.startsWith("video/");
  if (purpose === "voice" && !isAudio) return res.status(400).json({ error: "Voice messages must be audio files" });
  if (["avatar", "profile-banner", "server-icon", "server-banner"].includes(purpose) && !(isImage || isVideo)) return res.status(400).json({ error: "Profile media must be an image, GIF or video" });
  if (purpose === "chat" && !(isImage || isAudio || isVideo)) return res.status(400).json({ error: "Unsupported chat attachment" });
  if (purpose === "voice" && req.body.channelId && !(await canAccessChannel(String(req.body.channelId), req.user.id))) return res.status(403).json({ error: "Channel access denied" });

  const ext = allowed.get(mime);
  const storageKey = `${crypto.randomUUID()}.${ext}`;
  const filePath = path.join(mediaDir, storageKey);
  await fs.promises.writeFile(filePath, req.file.buffer, { flag: "wx" });
  const publicUrl = `${String(process.env.PUBLIC_BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, "")}/media/${storageKey}`;
  try {
    const asset = await prisma.mediaAsset.create({ data: { ownerId: req.user.id, storageKey, publicUrl, mimeType: mime, mediaType: purpose === "voice" ? "AUDIO" : isVideo ? "VIDEO" : isAudio ? "AUDIO" : isImage ? "IMAGE" : "FILE", sizeBytes: req.file.size, expiresAt: req.body.expiresInSeconds ? new Date(Date.now() + Math.min(Math.max(Number(req.body.expiresInSeconds), 60), 2592000) * 1000) : null } });
    if (purpose === "avatar" || purpose === "profile-banner") {
      await prisma.user.update({ where: { id: req.user.id }, data: purpose === "avatar" ? { avatarUrl: publicUrl } : { bannerUrl: publicUrl } });
    }
    if (purpose === "server-icon" || purpose === "server-banner") {
      const serverId = String(req.body.serverId || "");
      const server = await prisma.server.findFirst({ where: { id: serverId, ownerId: req.user.id }, select: { id: true } });
      if (!server) { await prisma.mediaAsset.delete({ where: { id: asset.id } }); await fs.promises.unlink(filePath).catch(() => {}); return res.status(403).json({ error: "Only the server owner can change server media" }); }
      await prisma.server.update({ where: { id: serverId }, data: purpose === "server-icon" ? { iconUrl: publicUrl } : { bannerUrl: publicUrl } });
    }
    res.status(201).json({ asset: { id: asset.id, url: asset.publicUrl, mimeType: asset.mimeType, mediaType: asset.mediaType, sizeBytes: asset.sizeBytes, expiresAt: asset.expiresAt }, loop: isImage && mime === "image/gif" || isVideo });
  } catch (error) { await fs.promises.unlink(filePath).catch(() => {}); throw error; }
}));

router.delete("/:id", asyncHandler(async (req, res) => {
  const asset = await prisma.mediaAsset.findFirst({ where: { id: req.params.id, ownerId: req.user.id, deletedAt: null } });
  if (!asset) return res.status(404).json({ error: "Media not found" });
  await prisma.mediaAsset.update({ where: { id: asset.id }, data: { deletedAt: new Date() } });
  res.json({ success: true, message: "Media queued for cleanup" });
}));
module.exports = router;

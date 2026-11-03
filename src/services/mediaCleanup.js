const fs = require("fs");
const path = require("path");
const prisma = require("../config/prisma");
const dir = path.resolve(process.env.MEDIA_DIR || path.join(process.cwd(), "storage", "media"));
let running = false;
async function cleanupExpiredMedia() {
  if (running) return;
  running = true;
  try {
    const now = new Date();
    const expired = await prisma.mediaAsset.findMany({ where: { deletedAt: { not: null } }, take: 100 });
    const due = await prisma.mediaAsset.findMany({ where: { expiresAt: { lte: now }, deletedAt: null }, take: 100 });
    for (const asset of [...expired, ...due]) {
      const url = asset.publicUrl;
      await prisma.message.updateMany({ where: { mediaUrl: url }, data: { mediaUrl: null, content: "[media expired]" } });
      await prisma.user.updateMany({ where: { OR: [{ avatarUrl: url }, { bannerUrl: url }] }, data: { avatarUrl: null, bannerUrl: null } });
      await prisma.server.updateMany({ where: { OR: [{ iconUrl: url }, { bannerUrl: url }] }, data: { iconUrl: null, bannerUrl: null } });
      await fs.promises.unlink(path.join(dir, asset.storageKey)).catch(() => {});
      await prisma.mediaAsset.delete({ where: { id: asset.id } }).catch(() => {});
    }
  } catch (error) { console.error("Media cleanup failed:", error.message); }
  finally { running = false; }
}
module.exports = { cleanupExpiredMedia };

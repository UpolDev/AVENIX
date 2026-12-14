const prisma = require("../config/prisma");
async function cleanupExpiredStoriesAndNotes() {
  const now = new Date();
  const [stories, notes] = await Promise.all([
    prisma.story.deleteMany({ where: { expiresAt: { lte: now } } }),
    prisma.note.deleteMany({ where: { expiresAt: { lte: now } } })
  ]);
  return { stories: stories.count, notes: notes.count };
}
module.exports = { cleanupExpiredStoriesAndNotes };

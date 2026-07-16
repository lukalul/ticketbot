/**
 * Attachment + avatar download engine.
 *
 * Discord invalidates attachment/avatar URLs when the host channel is
 * deleted (or, for avatars, whenever the user changes their picture), so
 * every attachment posted in a ticket AND every message author's avatar are
 * downloaded to disk as they're seen. Images get inlined (base64) into the
 * HTML transcript so it stays intact forever, animated avatars included —
 * a GIF stays a real animated GIF once base64-embedded, since the animation
 * lives in the image data itself, not in how it was loaded. All original
 * files are archived under data/transcripts/files/ when the ticket ends.
 */
const fs = require('fs');
const path = require('path');
const { DATA_DIR, TRANSCRIPTS_DIR } = require('./db');

const ATTACH_DIR = path.join(DATA_DIR, 'attachments');
const AVATAR_DIR = path.join(DATA_DIR, 'avatars');
const FILES_ARCHIVE_DIR = path.join(TRANSCRIPTS_DIR, 'files');

const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024; // skip anything bigger than 25MB
const MAX_AVATAR_BYTES = 2 * 1024 * 1024; // avatars are always small; 2MB is generous

function sanitize(name) {
  return String(name).replace(/[^\w.\-]+/g, '_').slice(0, 80) || 'file';
}

/** Download every attachment of a message. Returns the enriched attachment list. */
async function downloadMessageAttachments(channelId, message) {
  const results = [];
  let index = 0;

  for (const a of message.attachments.values()) {
    const entry = {
      name: a.name,
      url: a.url,
      contentType: a.contentType ?? null,
      size: a.size ?? null,
    };

    if ((a.size ?? 0) <= MAX_DOWNLOAD_BYTES) {
      try {
        const res = await fetch(a.url);
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          const dir = path.join(ATTACH_DIR, channelId);
          fs.mkdirSync(dir, { recursive: true });
          const file = path.join(dir, `${message.id}_${index}_${sanitize(a.name)}`);
          fs.writeFileSync(file, buf);
          entry.localPath = file;
        }
      } catch (err) {
        console.error(`Attachment download failed (${a.name}):`, err.message);
      }
    }

    results.push(entry);
    index++;
  }

  return results;
}

/**
 * Download one author's avatar for this ticket channel, once. Re-uses the
 * file on disk if it's already been fetched for this author in this ticket
 * (avatars don't need re-downloading per message). Returns
 * { localPath, contentType } or null if unavailable/too large/failed.
 */
async function downloadAvatar(channelId, userId, avatarURL) {
  if (!avatarURL) return null;

  const dir = path.join(AVATAR_DIR, channelId);
  const ext = (avatarURL.split('?')[0].match(/\.(\w+)$/) || [, 'png'])[1].toLowerCase();
  const file = path.join(dir, `${userId}.${ext}`);

  if (fs.existsSync(file)) {
    return { localPath: file, contentType: extToContentType(ext) };
  }

  try {
    const res = await fetch(avatarURL);
    if (!res.ok) return null;
    const contentType = res.headers.get('content-type') || extToContentType(ext);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_AVATAR_BYTES) return null;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, buf);
    return { localPath: file, contentType };
  } catch (err) {
    console.error(`Avatar download failed (user ${userId}):`, err.message);
    return null;
  }
}

function extToContentType(ext) {
  return { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }[ext] || 'image/png';
}

/**
 * When a ticket ends, move its downloaded attachments and avatars into the
 * permanent archive next to the transcripts. Returns the archive path or null.
 */
function archiveAttachments(channelId, ticketName) {
  const attachSrc = path.join(ATTACH_DIR, channelId);
  const avatarSrc = path.join(AVATAR_DIR, channelId);
  if (!fs.existsSync(attachSrc) && !fs.existsSync(avatarSrc)) return null;

  try {
    const dest = path.join(FILES_ARCHIVE_DIR, `${sanitize(ticketName)}-${channelId}`);
    fs.mkdirSync(dest, { recursive: true });
    if (fs.existsSync(attachSrc)) fs.renameSync(attachSrc, path.join(dest, 'attachments'));
    if (fs.existsSync(avatarSrc)) fs.renameSync(avatarSrc, path.join(dest, 'avatars'));
    return dest;
  } catch (err) {
    console.error('Failed to archive attachments/avatars:', err.message);
    return null;
  }
}

module.exports = { downloadMessageAttachments, downloadAvatar, archiveAttachments };

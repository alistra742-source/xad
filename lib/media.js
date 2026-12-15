'use strict';
// Load uploaded images and videos so they can go out as real Discord
// attachments. A private site URL cannot be fetched by Discord, so embeds
// with /uploads/... links never showed the picture. Files are stored on disk
// and in Postgres; the database copy keeps them after a deploy or restart.
const fs = require('fs');
const path = require('path');
const { q } = require('./db');

const UPLOADS = path.join(__dirname, '..', 'uploads');
const UPLOAD_PATH = /^\/uploads\/(\d+)\/([a-f0-9]+\.(png|jpe?g|gif|webp|mp4|webm|mov))$/i;
const MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
};

function mimeFor(name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  return MIME[ext] || 'application/octet-stream';
}

// Turn saved config URLs into attachment files for one account.
// Only the owner's own uploads are used. Max 10 attachments per message.
async function filesFor(ownerId, urls) {
  const out = [];
  for (const u of (urls || []).slice(0, 12)) {
    let pathname;
    try {
      pathname = new URL(String(u)).pathname;
    } catch {
      continue;
    }
    const m = pathname.match(UPLOAD_PATH);
    if (!m) continue;
    if (Number(m[1]) !== Number(ownerId)) continue;
    const name = m[2];
    const file = path.join(UPLOADS, m[1], name);
    let data = null;
    try {
      data = await fs.promises.readFile(file);
    } catch {
      data = null;
    }
    if (!data || !data.length) {
      try {
        const r = await q('SELECT data FROM uploads WHERE user_id = $1 AND name = $2', [Number(m[1]), name]);
        data = r.rows[0] && r.rows[0].data ? r.rows[0].data : null;
      } catch {
        data = null;
      }
    }
    if (!data || !data.length) continue;
    out.push({ name, data: Buffer.from(data), contentType: mimeFor(name) });
    if (out.length >= 10) break;
  }
  return out;
}

module.exports = { filesFor, mimeFor, UPLOADS: UPLOADS };

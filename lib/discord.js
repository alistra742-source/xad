'use strict';
// Message scheduler. Uses an official Discord bot token (Developer Portal bot),
// never a user account token.
const { q } = require('./db');
const { decrypt } = require('./wallet');

const API = 'https://discord.com/api/v10';
const MIN_WAIT_MS = 3000;

// userId -> { msgIndex, timer, active }
const loops = new Map();

function authHeader(token) {
  return { authorization: `Bot ${token}`, 'content-type': 'application/json' };
}

async function call(token, path, init) {
  const res = await fetch(API + path, Object.assign({ headers: authHeader(token) }, init || {}));
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const msg = (body && (body.message || body.error)) || `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.retryAfter = body && body.retry_after ? Number(body.retry_after) : 0;
    throw err;
  }
  return body;
}

async function validateToken(token) {
  if (!token || typeof token !== 'string' || token.length < 20) {
    return { ok: false, error: 'token looks too short' };
  }
  try {
    const me = await call(token.trim(), '/users/@me');
    if (!me || !me.bot) return { ok: false, error: 'this is a user token, not a bot token' };
    return { ok: true, id: me.id, name: me.username };
  } catch (err) {
    return { ok: false, error: err.status === 401 ? 'token rejected by Discord' : err.message };
  }
}

function parseChannels(raw) {
  return String(raw || '')
    .split(/[\s,.;|]+/)
    .map((s) => s.trim())
    .filter((s) => /^\d{15,22}$/.test(s))
    .slice(0, 20);
}

function buildPayload(text, images, videos) {
  const embeds = [];
  for (const url of images.slice(0, 8)) embeds.push({ image: { url } });
  for (const url of videos.slice(0, 4)) embeds.push({ video: { url } });
  const payload = { content: String(text || '').slice(0, 2000) };
  if (embeds.length) payload.embeds = embeds.slice(0, 10);
  return payload;
}

async function sendAll(token, channels, payload) {
  const out = [];
  await Promise.all(
    channels.map(async (channel) => {
      try {
        await call(token, `/channels/${channel}/messages`, {
          method: 'POST',
          body: JSON.stringify(Object.assign({}, payload, { allowed_mentions: { parse: [] } })),
        });
        out.push({ channel, ok: true });
      } catch (err) {
        out.push({ channel, ok: false, error: err.message, status: err.status || 0 });
        if (err.status === 429 && err.retryAfter) {
          await new Promise((r) => setTimeout(r, Math.min(30000, err.retryAfter * 1000)));
        }
      }
    })
  );
  return out;
}

async function log(userId, results) {
  for (const r of results.slice(0, 25)) {
    await q('INSERT INTO send_log (user_id, channel, ok, error) VALUES ($1, $2, $3, $4)', [
      userId,
      r.channel,
      !!r.ok,
      r.error || null,
    ]).catch(() => {});
  }
  await q(
    `DELETE FROM send_log WHERE id IN (
       SELECT id FROM send_log WHERE user_id = $1 ORDER BY created_at DESC OFFSET 500
     )`,
    [userId]
  ).catch(() => {});
}

async function halt(userId, patch) {
  stop(userId);
  await q('UPDATE configs SET running = false' + (patch || '') + ' WHERE user_id = $1', [userId]).catch(() => {});
}

async function tick(userId) {
  const owner = Number(userId);
  const state = loops.get(owner);
  if (!state || state.active === false) return;

  const r = await q(
    `SELECT c.*, u.plan_expires_at FROM configs c JOIN users u ON u.id = c.user_id WHERE c.user_id = $1`,
    [owner]
  );
  const cfg = r.rows[0];
  if (!cfg || !cfg.running || state.active === false) return;

  if (!cfg.plan_expires_at || new Date(cfg.plan_expires_at).getTime() < Date.now()) {
    return halt(owner);
  }
  if (!cfg.token_enc) return halt(owner, ', token_valid = false');

  let token;
  try {
    token = decrypt(cfg.token_enc);
  } catch {
    return halt(owner, ', token_valid = false');
  }

  const channels = parseChannels(cfg.channels);
  const messages = Array.isArray(cfg.messages) && cfg.messages.length ? cfg.messages : ['Hi'];
  const images = Array.isArray(cfg.images) ? cfg.images : [];
  const videos = Array.isArray(cfg.videos) ? cfg.videos : [];

  if (channels.length) {
    const text = messages[state.msgIndex % messages.length];
    const results = await sendAll(token, channels, buildPayload(text, images, videos));
    await log(owner, results);
    const bad = results.filter((x) => !x.ok);
    if (bad.length) {
      console.warn(`[discord] user=${owner} ${bad.length}/${results.length} failed: ${bad[0].error}`);
    }
    state.msgIndex = (state.msgIndex + 1) % messages.length;
  }

  if (state.active === false) return;
  const interval = Math.max(MIN_WAIT_MS, (Number(cfg.wait_seconds) || 5) * 1000);
  state.timer = setTimeout(() => {
    tick(owner).catch((err) => {
      console.error(`[discord] loop error user=${owner}: ${err.message}`);
      if (state.active !== false) {
        state.timer = setTimeout(() => tick(owner), Math.max(MIN_WAIT_MS, interval));
        loops.set(owner, state);
      }
    });
  }, interval);
  loops.set(owner, state);
}

function start(userId) {
  stop(userId);
  const owner = Number(userId);
  const state = { msgIndex: 0, timer: null, active: true };
  loops.set(owner, state);
  state.timer = setTimeout(() => {
    tick(owner).catch((err) => console.error(`[discord] first pass user=${owner}: ${err.message}`));
  }, 250);
}

function stop(userId) {
  const owner = Number(userId);
  const cur = loops.get(owner);
  if (cur) {
    cur.active = false;
    clearTimeout(cur.timer);
    loops.delete(owner);
    return true;
  }
  return false;
}

function running() {
  return Array.from(loops.keys());
}

async function resumeAll() {
  const r = await q(
    `SELECT c.user_id FROM configs c JOIN users u ON u.id = c.user_id
      WHERE c.running = true AND c.token_enc IS NOT NULL
        AND u.plan_expires_at IS NOT NULL AND u.plan_expires_at > now()`
  ).catch(() => ({ rows: [] }));
  for (const row of r.rows) start(row.user_id);
  if (r.rows.length) console.log(`[discord] resumed ${r.rows.length} loop(s)`);
}

module.exports = {
  validateToken,
  parseChannels,
  buildPayload,
  sendAll,
  start,
  stop,
  running,
  resumeAll,
  tick,
};

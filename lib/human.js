'use strict';
// Human-like send layer for the Discord REST API with a user token.
// Everything here shapes timing and headers: typing state, order,
// jitter, pauses and per-channel pacing.
const API = 'https://discord.com/api/v10';

// Current stable browser build. Discord only reads the major version.
const BUILD = '131';
const SUPER = {
  os: 'Windows',
  browser: 'Chrome',
  device: '',
  system_locale: 'en-US',
  has_client_mods: false,
  client_version: '0.0.0',
  os_version: '10',
  client_build_number: 350000,
  client_event_source: null,
  release_channel: 'stable',
  browser_user_agent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  browser_version: '131.0.0.0',
  os_arch: 'x64',
};
const SUPER_HEADER = Buffer.from(JSON.stringify(SUPER)).toString('base64');

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

function headers(token, extra) {
  return Object.assign(
    {
      authorization: token,
      'content-type': 'application/json',
      'user-agent': SUPER.browser_user_agent,
      'x-super-properties': SUPER_HEADER,
      'x-discord-locale': 'en-US',
      'x-discord-timezone': 'Europe/London',
      'accept-language': 'en-GB,en-US;q=0.9,en;q=0.8',
      accept: '*/*',
      'accept-encoding': 'gzip, deflate, br, zstd',
      origin: 'https://discord.com',
      referer: 'https://discord.com/channels/@me',
      'sec-ch-ua': `"Chromium";v="${BUILD}", "Not_A Brand";v="24"`,
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Windows"',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
      priority: 'u=1, i',
    },
    extra || {}
  );
}

async function call(token, path, init) {
  const res = await fetch(API + path, Object.assign({ headers: headers(token) }, init || {}));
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

function lookLikeUserToken(token) {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3) return false;
  try {
    return /^\d{15,22}$/.test(Buffer.from(parts[0], 'base64').toString('utf8'));
  } catch {
    return false;
  }
}

async function validateToken(token) {
  const t = String(token || '').trim();
  if (!lookLikeUserToken(t)) {
    return { ok: false, error: 'this is not a user token (expected three parts, no "Bot" prefix)' };
  }
  try {
    const me = await call(t, '/users/@me');
    if (!me || !me.id) return { ok: false, error: 'unexpected reply from Discord' };
    if (me.bot) return { ok: false, error: 'this is a bot token, paste the account token' };
    return { ok: true, id: me.id, name: me.global_name || me.username || me.id, username: me.username || '' };
  } catch (err) {
    return { ok: false, error: err.status === 401 ? 'token rejected by Discord' : err.message };
  }
}

// Random float in [min, max].
function jitter(min, max) {
  return min + Math.random() * (max - min);
}

// Long gaps now and then, so the account is not on a perfect clock.
function maybeBreak(minGapMs, maxGapMs) {
  if (Math.random() < 0.22) return maxGapMs * jitter(1.2, 1.9);
  return minGapMs + (maxGapMs - minGapMs) * jitter(0.35, 1);
}

// Order the channels by a random rank, so the first channel changes.
function mix(channels) {
  return channels
    .map((c) => ({ c, k: Math.random() }))
    .sort((a, b) => a.k - b.k)
    .map((x) => x.c);
}

// Typing lasts about as long as a person needs to write the text.
function typingMs(text) {
  const words = String(text || '').split(/\s+/).filter(Boolean).length;
  return Math.min(9000, Math.max(1200, words * jitter(220, 380)));
}

async function startTyping(token, channel) {
  try {
    await call(token, `/channels/${channel}/typing`, { method: 'POST' });
  } catch {
    /* typing is cosmetic; never block a send on it */
  }
}

const buckets = new Map();

// Discord gives 5 messages per 5 seconds per channel. Keep a local clock.
function pace(channel, gapMs) {
  const last = buckets.get(channel) || 0;
  const wait = Math.max(0, 1200 - (Date.now() - last), gapMs);
  buckets.set(channel, Date.now() + wait);
  return wait;
}

function buildPayload(text, images, videos) {
  const embeds = [];
  for (const url of images.slice(0, 8)) embeds.push({ image: { url } });
  for (const url of videos.slice(0, 4)) embeds.push({ video: { url } });
  const payload = {
    content: String(text || '').slice(0, 2000),
    nonce: `${Date.now()}${Math.floor(Math.random() * 1e6)}`,
    tts: false,
    allowed_mentions: { parse: [] },
  };
  if (embeds.length) payload.embeds = embeds.slice(0, 10);
  return payload;
}

async function sendOne(token, channel, payload, opts) {
  const o = opts || {};
  const gap = o.gapMs == null ? 1200 : o.gapMs;
  try {
    await sleep(pace(channel, gap));
    if (o.typing !== false) {
      await startTyping(token, channel);
      await sleep(typingMs(payload.content));
    }
    const msg = await call(token, `/channels/${channel}/messages`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return { channel, ok: true, id: msg && msg.id };
  } catch (err) {
    if (err.status === 429 && err.retryAfter) {
      await sleep(Math.min(30000, err.retryAfter * 1000 + jitter(300, 900)));
      return sendOne(token, channel, payload, Object.assign({}, o, { typing: false }));
    }
    return { channel, ok: false, error: err.message, status: err.status || 0 };
  }
}

// Send to many channels in a mixed order, with gaps between each one.
async function sendAll(token, channels, payload, opts) {
  const order = mix(channels);
  const out = [];
  for (const channel of order) {
    out.push(await sendOne(token, channel, payload, opts));
  }
  return out;
}

module.exports = {
  call,
  lookLikeUserToken,
  validateToken,
  buildPayload,
  sendOne,
  sendAll,
  jitter,
  maybeBreak,
  typingMs,
  mix,
  sleep,
  BUILD,
};

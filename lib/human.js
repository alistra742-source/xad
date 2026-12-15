'use strict';
// Human-like send layer for the Discord REST API with a user token.
// Everything here shapes timing and headers: typing state, order,
// jitter, pauses and per-channel pacing.
// The web client talks API v9. Bots use v10; a user token should look like
// the browser, so v9 is the right version here.
const API_VERSION = 'v9';
const API = `https://discord.com/api/${API_VERSION}`;

// Identity of the client. Discord ships a new build most days, so the build
// number is refreshed from the app shell and the values below are only the
// fallback for when that read fails.
const BUILD = '152';
const CHROME_VERSION = '152.0.7977.169';
const CLIENT_VERSION = '1.0.9270';
const FALLBACK_BUILD_NUMBER = 679963;
const NATIVE_BUILD = 99581;
const OS_VERSION = '10.0.19045';

const identity = {
  buildNumber: FALLBACK_BUILD_NUMBER,
  at: 0,
};

// One launch id per process, like a browser tab that stays open.
const LAUNCH_ID = require('crypto').randomUUID();

function superProperties() {
  return {
    os: 'Windows',
    browser: 'Chrome',
    device: '',
    system_locale: 'en-US',
    has_client_mods: false,
    client_version: CLIENT_VERSION,
    os_version: OS_VERSION,
    os_sdk_version: '19045',
    os_arch: 'x64',
    app_arch: 'x64',
    client_build_number: identity.buildNumber,
    native_build_number: NATIVE_BUILD,
    client_event_source: null,
    client_launch_id: LAUNCH_ID,
    release_channel: 'stable',
    browser_user_agent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${BUILD}.0.0.0 Safari/537.36`,
    browser_version: CHROME_VERSION,
  };
}

// Read the live build number from the app shell. Cached for 12 hours.
async function refreshBuild(force) {
  if (!force && identity.at && Date.now() - identity.at < 12 * 60 * 60 * 1000) return identity.buildNumber;
  try {
    const res = await fetch('https://discord.com/app', {
      headers: { 'user-agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${BUILD}.0.0.0 Safari/537.36` },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const html = await res.text();
      const m = html.match(/["']BUILD_NUMBER["']\s*:\s*(?:"(\d+)"|'(\d+)'|(\d+))/i);
      const n = m && Number(m[1] || m[2] || m[3]);
      if (Number.isSafeInteger(n) && n > 1000) identity.buildNumber = n;
    }
  } catch {
    /* keep the fallback */
  }
  identity.at = Date.now();
  return identity.buildNumber;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

function headers(token, extra) {
  const superProps = Buffer.from(JSON.stringify(superProperties())).toString('base64');
  return Object.assign(
    {
      authorization: token,
      'content-type': 'application/json',
      'user-agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${BUILD}.0.0.0 Safari/537.36`,
      'x-super-properties': superProps,
      'x-discord-locale': 'en-US',
      'x-discord-timezone': 'Europe/London',
      'accept-language': 'en-GB,en-US;q=0.9,en;q=0.8',
      accept: '*/*',
      'accept-encoding': 'gzip, deflate, br, zstd',
      origin: 'https://discord.com',
      referer: 'https://discord.com/channels/@me',
      'sec-ch-ua': `"Google Chrome";v="${BUILD}", "Chromium";v="${BUILD}", "Not_A Brand";v="24"`,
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
  const opts = init || {};
  const h = headers(token);
  const isForm = typeof FormData !== 'undefined' && opts.body instanceof FormData;
  if (isForm) delete h['content-type'];
  const res = await fetch(API + path, Object.assign({}, opts, { headers: Object.assign(h, opts.headers || {}) }));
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
    err.code = body && body.code ? Number(body.code) : 0;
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

// Files go out as real attachments, not embeds with a site link (Discord
// cannot read a private /uploads link).
function buildPayload(text, files) {
  const payload = {
    content: String(text || '').slice(0, 2000),
    nonce: `${Date.now()}${Math.floor(Math.random() * 1e6)}`,
    tts: false,
    allowed_mentions: { parse: [] },
  };
  if (Array.isArray(files) && files.length) {
    payload.attachments = files.slice(0, 10).map((f, i) => ({ id: i, filename: f.name }));
  }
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
    let body;
    if (Array.isArray(o.files) && o.files.length) {
      const fd = new FormData();
      fd.append('payload_json', JSON.stringify(payload));
      o.files.slice(0, 10).forEach((f, i) => {
        fd.append(`files[${i}]`, new Blob([f.data], { type: f.contentType || 'application/octet-stream' }), f.name);
      });
      body = fd;
    } else {
      body = JSON.stringify(payload);
    }
    const msg = await call(token, `/channels/${channel}/messages`, {
      method: 'POST',
      body,
    });
    return { channel, ok: true, id: msg && msg.id };
  } catch (err) {
    if (err.status === 429 && err.retryAfter) {
      await sleep(Math.min(30000, err.retryAfter * 1000 + jitter(300, 900)));
      return sendOne(token, channel, payload, Object.assign({}, o, { typing: false }));
    }
    return { channel, ok: false, error: err.message, status: err.status || 0, code: err.code || 0 };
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

// Keep the build number fresh while the process runs.
refreshBuild().catch(() => {});
setInterval(() => refreshBuild(true).catch(() => {}), 12 * 60 * 60 * 1000).unref();

module.exports = {
  call,
  headers,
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
  refreshBuild,
  superProperties,
  API,
  API_VERSION,
  BUILD,
};

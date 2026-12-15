'use strict';
// Sender built on @trickstarcandina/discordjs-selfbot, the maintained
// successor to discord.js-selfbot-v13 (based on discord.js 14.28.1).
// It uses the library's own selfbot REST client (src/rest/SelfbotREST.js):
// Chrome TLS ciphers, browser headers, client hints, x-super-properties, the
// user token with no "Bot" prefix, and the library's rate limit handling.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (min, max) => min + Math.random() * (max - min);

let Routes = null;
let createSelfbotREST = null;
try {
  Routes = require('@trickstarcandina/discordjs-selfbot').Routes;
  createSelfbotREST = require('@trickstarcandina/discordjs-selfbot/src/rest/SelfbotREST.js').createSelfbotREST;
} catch {
  createSelfbotREST = null;
}

const clients = new Map();

function enabled() {
  return !!createSelfbotREST && String(process.env.SEND_MODE || 'selfbot').toLowerCase() !== 'http';
}

function restFor(token) {
  let r = clients.get(token);
  if (r) return r;
  r = createSelfbotREST({
    // No extra headers: the library builds the browser set itself.
    http: { headers: {} },
    rest: { version: '9', retries: 2, timeout: 15000 },
    captchaSolver: null,
    captchaRetryLimit: 3,
  });
  r.setToken(token);
  clients.set(token, r);
  return r;
}

function typingMs(text) {
  const words = String(text || '').split(/\s+/).filter(Boolean).length;
  return Math.min(9000, Math.max(1200, words * jitter(220, 380)));
}

async function sendOne(token, channel, payload, opts) {
  const o = opts || {};
  const rest = restFor(token);
  // @discordjs/rest clears its token on a 401. Put it back so one bad reply
  // cannot break the next request.
  rest.setToken(token);
  try {
    if (o.typing !== false) {
      await rest.post(Routes.channelTyping(channel)).catch(() => {});
      rest.setToken(token);
      await sleep(typingMs(payload.content));
    }
    const files = Array.isArray(o.files) && o.files.length ? o.files.slice(0, 10) : undefined;
    const msg = await rest.post(Routes.channelMessages(channel), files ? { body: payload, files } : { body: payload });
    return { channel, ok: true, id: msg && msg.id };
  } catch (err) {
    const status = Number(err && (err.status || (err.rawError && err.rawError.code) || 0)) || 0;
    const retryAfter = Number(err && (err.retryAfter || (err.rawError && err.rawError.retry_after) || 0)) || 0;
    if (status === 429 && retryAfter) {
      await sleep(Math.min(30000, retryAfter * 1000 + jitter(300, 900)));
      return sendOne(token, channel, payload, Object.assign({}, o, { typing: false }));
    }
    const code = Number((err && ((err.rawError && err.rawError.code) || err.code)) || 0) || 0;
    const msg = (err && (err.message || (err.rawError && err.rawError.message))) || 'send failed';
    return { channel, ok: false, error: String(msg).slice(0, 200), status, code };
  }
}

async function sendAll(token, channels, payload, opts) {
  const order = channels
    .map((c) => ({ c, k: Math.random() }))
    .sort((a, b) => a.k - b.k)
    .map((x) => x.c);
  const out = [];
  for (const channel of order) {
    out.push(await sendOne(token, channel, payload, opts));
  }
  return out;
}

module.exports = { enabled, sendAll, sendOne, restFor, available: () => !!createSelfbotREST };

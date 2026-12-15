'use strict';
// Sender built on @trickstarcandina/discordjs-selfbot, the maintained
// successor to discord.js-selfbot-v13 (based on discord.js 14.28.1).
// It uses the library REST client with the API v9, no "Bot" prefix and the
// browser headers from lib/human.js, so rate limits and retries are handled
// by the library while the request still looks like the web client.
const human = require('./human');

let REST = null;
let Routes = null;
try {
  const sb = require('@trickstarcandina/discordjs-selfbot');
  REST = sb.REST;
  Routes = sb.Routes;
} catch {
  REST = null;
}

const clients = new Map();

function enabled() {
  return !!REST && String(process.env.SEND_MODE || 'selfbot').toLowerCase() !== 'http';
}

function restFor(token) {
  let r = clients.get(token);
  if (r) return r;
  const base = human.headers(token);
  const headers = {};
  for (const key of Object.keys(base)) {
    if (key === 'authorization' || key === 'content-type') continue;
    headers[key] = base[key];
  }
  r = new REST({
    api: 'https://discord.com/api',
    version: human.API_VERSION.replace(/^v/, ''),
    authPrefix: '',
    headers,
    retries: 2,
    timeout: 15000,
    userAgentAppendix: '',
  });
  r.setToken(token);
  clients.set(token, r);
  return r;
}

async function sendOne(token, channel, payload, opts) {
  const o = opts || {};
  const rest = restFor(token);
  try {
    if (o.typing !== false) {
      await rest.post(Routes.channelTyping(channel)).catch(() => {});
      await human.sleep(human.typingMs(payload.content));
    }
    const msg = await rest.post(Routes.channelMessages(channel), { body: payload });
    return { channel, ok: true, id: msg && msg.id };
  } catch (err) {
    const status = Number(err && (err.status || (err.rawError && err.rawError.code) || 0)) || 0;
    const retryAfter = Number(err && (err.retryAfter || (err.rawError && err.rawError.retry_after) || 0)) || 0;
    if (status === 429 && retryAfter) {
      await human.sleep(Math.min(30000, retryAfter * 1000 + human.jitter(300, 900)));
      return sendOne(token, channel, payload, Object.assign({}, o, { typing: false }));
    }
    const msg = (err && (err.message || err.rawError?.message)) || 'send failed';
    return { channel, ok: false, error: String(msg).slice(0, 200), status };
  }
}

async function sendAll(token, channels, payload, opts) {
  const order = human.mix(channels);
  const out = [];
  for (const channel of order) {
    out.push(await sendOne(token, channel, payload, opts));
  }
  return out;
}

module.exports = { enabled, sendAll, sendOne, available: () => !!REST };

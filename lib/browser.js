'use strict';
// Optional browser sender. Discord web runs inside Camoufox, a hardened
// Firefox build, and the message is posted from the page. The traffic then
// comes from a real browser: TLS, HTTP/2, cookies and client hints all match.
//
// Turn it on with SEND_MODE=browser. Without it the plain HTTP sender in
// lib/human.js is used.
const crypto = require('crypto');
const human = require('./human');

let browserPromise = null;
const sessions = new Map();

function enabled() {
  return String(process.env.SEND_MODE || '').toLowerCase() === 'browser';
}

function keyFor(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 16);
}

async function launch() {
  if (browserPromise) return browserPromise;
  browserPromise = (async () => {
    // camoucat is the current name of the launcher; camoufox still works.
    let launchFn;
    try {
      launchFn = require('camoucat').Camoucat;
    } catch {
      launchFn = require('camoufox').Camoufox;
    }
    const opts = {
      headless: true,
      humanize: true,
      locale: 'en-US',
      // One fixed identity per deployment, so the account always looks the same.
      os: 'windows',
      // Stock canvas: the noise makes the browser read as a privacy build.
      canvas_noise: false,
      i_know_what_im_doing: true,
    };
    if (process.env.CAMOUFOX_PROXY) {
      const url = new URL(process.env.CAMOUFOX_PROXY);
      opts.proxy = {
        server: `${url.protocol}//${url.host}`,
        username: url.username ? decodeURIComponent(url.username) : undefined,
        password: url.password ? decodeURIComponent(url.password) : undefined,
      };
      opts.geoip = true;
    }
    const browser = await launchFn(opts);
    console.log('[browser] camoufox ready');
    return browser;
  })().catch((err) => {
    browserPromise = null;
    throw err;
  });
  return browserPromise;
}

// One page per token, kept open so the session looks like a tab that stays.
async function session(token) {
  const key = keyFor(token);
  const open = sessions.get(key);
  if (open && !open.page.isClosed()) return open;

  const browser = await launch();
  const context = await browser.newContext({
    locale: 'en-US',
    timezoneId: process.env.BROWSER_TIMEZONE || 'Europe/London',
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(45000);

  await page.goto('https://discord.com/login', { waitUntil: 'domcontentloaded' });
  await page.evaluate((t) => {
    localStorage.setItem('token', JSON.stringify(t));
  }, token);
  await page.goto('https://discord.com/channels/@me', { waitUntil: 'domcontentloaded' });

  const s = { context, page };
  sessions.set(key, s);
  return s;
}

async function post(token, channelId, payload) {
  const { page } = await session(token);
  return page.evaluate(
    async ({ channelId, payload, token }) => {
      const r = await fetch(`/api/v9/channels/${channelId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: token },
        body: JSON.stringify(payload),
        credentials: 'include',
      });
      const text = await r.text();
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }
      return { status: r.status, body };
    },
    { channelId, payload, token }
  );
}

async function typing(token, channelId) {
  try {
    const { page } = await session(token);
    await page.evaluate(
      async ({ channelId, token }) => {
        await fetch(`/api/v9/channels/${channelId}/typing`, {
          method: 'POST',
          headers: { authorization: token },
          credentials: 'include',
        });
      },
      { channelId, token }
    );
  } catch {
    /* typing is cosmetic */
  }
}

async function sendOne(token, channel, payload, opts) {
  const o = opts || {};
  try {
    if (o.typing !== false) {
      await typing(token, channel);
      await human.sleep(human.typingMs(payload.content));
    }
    const res = await post(token, channel, payload);
    if (res.status >= 200 && res.status < 300) return { channel, ok: true, id: res.body && res.body.id };
    const msg = (res.body && (res.body.message || res.body.error)) || `HTTP ${res.status}`;
    if (res.status === 429 && res.body && res.body.retry_after) {
      await human.sleep(Math.min(30000, res.body.retry_after * 1000 + human.jitter(300, 900)));
      return sendOne(token, channel, payload, Object.assign({}, o, { typing: false }));
    }
    return { channel, ok: false, error: msg, status: res.status };
  } catch (err) {
    return { channel, ok: false, error: String(err.message || err).slice(0, 200), status: 0 };
  }
}

// Same shape as human.sendAll: a mixed order, a gap between channels.
async function sendAll(token, channels, payload, opts) {
  const order = human.mix(channels);
  const out = [];
  for (const channel of order) {
    out.push(await sendOne(token, channel, payload, opts));
  }
  return out;
}

async function closeAll() {
  for (const [key, s] of sessions) {
    try {
      await s.context.close();
    } catch {
      /* ignore */
    }
    sessions.delete(key);
  }
  if (browserPromise) {
    try {
      const b = await browserPromise;
      await b.close();
    } catch {
      /* ignore */
    }
    browserPromise = null;
  }
}

module.exports = { enabled, sendOne, sendAll, closeAll, launch, session };

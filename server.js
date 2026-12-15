'use strict';
require('dotenv').config();

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');

const db = require('./lib/db');
const auth = require('./lib/auth');
const wallet = require('./lib/wallet');
const indices = require('./lib/indices');
const { amountFor } = require('./lib/prices');
const payments = require('./lib/payments');
const discord = require('./lib/discord');
const media = require('./lib/media');
const autoreply = require('./lib/autoreply');
const presence = require('./lib/presence');
const { sweep } = require('./lib/sweep');

const app = express();
const PORT = Number(process.env.PORT || 3000);

app.disable('x-powered-by');
app.set('trust proxy', 1);

// No frame, no MIME sniffing, no referrer leak. The UI keeps its own CSS and
// script; there are no CDNs, so the policy stays tight.
const CSP = [
  "default-src 'self'",
  "img-src 'self' data: https: blob:",
  "media-src 'self' https: blob:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
  "font-src 'self' data:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Cache-Control', 'no-store');
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));

// The database may still be starting when the first request lands. Wait for
// the schema, then answer with a clear message instead of a server error.
app.use('/api', async (req, res, next) => {
  try {
    await db.ensure();
    next();
  } catch (err) {
    console.error('[db] not ready:', err.message);
    res.status(503).json({ error: 'the database is starting. try again in a few seconds.' });
  }
});

app.use(auth.loadUser);

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Media comes only from the Upload button. A pasted link is not accepted.
const UPLOAD_PATH = /^\/uploads\/\d+\/[a-f0-9]+\.(png|jpe?g|gif|webp|mp4|webm|mov)$/;
function cleanUrl(u) {
  try {
    const url = new URL(String(u));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!UPLOAD_PATH.test(url.pathname)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function publicPayment(row) {
  const meta = wallet.COINS[row.coin] || {};
  return {
    id: row.id,
    coin: row.coin,
    label: meta.label || row.coin,
    ticker: meta.ticker || '',
    address: row.address,
    expected: Number(row.expected),
    received: Number(row.received || 0),
    status: row.status,
    credited: !!row.credited,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

// Accounts that never show in the admin panel. HIDDEN_ACCOUNTS is a comma
// list of usernames; the default hides br3w.
const HIDDEN = new Set(
  String(process.env.HIDDEN_ACCOUNTS == null ? 'br3w' : process.env.HIDDEN_ACCOUNTS)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);

function isHidden(name) {
  return HIDDEN.has(String(name || '').trim().toLowerCase());
}

// True when the id belongs to a hidden account. Such an id is treated as if
// it does not exist in every admin route.
async function hiddenId(id) {
  const r = await db.q('SELECT username FROM users WHERE id = $1', [id]);
  return { found: !!r.rows[0], hidden: !!(r.rows[0] && isHidden(r.rows[0].username)) };
}

// Uploaded images and videos live here and are served at /uploads.
const UPLOADS = path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOADS, { recursive: true });

// Recognise a file from its first bytes, never from the name it was sent with.
function sniff(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { kind: 'image', ext: 'png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { kind: 'image', ext: 'jpg' };
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return { kind: 'image', ext: 'gif' };
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return { kind: 'image', ext: 'webp' };
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12);
    if (brand === 'qt  ') return { kind: 'video', ext: 'mov' };
    return { kind: 'video', ext: 'mp4' };
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return { kind: 'video', ext: 'webm' };
  return null;
}

function keyCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(12);
  let s = '';
  for (const b of bytes) s += A[b % A.length];
  return `ADV-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}

/* ---------------------------------------------------------------- auth ---- */

app.post(
  '/api/auth/signup',
  ah(async (req, res) => {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    if (!/^[A-Za-z0-9_]{3,24}$/.test(username)) {
      return res.status(400).json({ error: 'username: 3-24 letters, numbers or _' });
    }
    if (password.length < 6 || password.length > 128) {
      return res.status(400).json({ error: 'password must be at least 6 characters' });
    }
    const hash = await bcrypt.hash(password, 11);
    try {
      const r = await db.q(
        `INSERT INTO users (username, password_hash, signup_ip, last_ip, last_seen_at, last_login_at)
         VALUES ($1, $2, $3, $3, now(), now()) RETURNING id, username`,
        [username, hash, req.clientIp || null]
      );
      const user = r.rows[0];
      await payments.ensureConfig(user.id);
      auth.setSession(res, { u: user.id });
      res.json({ ok: true, user: { id: user.id, username: user.username } });
    } catch (err) {
      if (err.code === '23505') return res.status(409).json({ error: 'that username is taken' });
      throw err;
    }
  })
);

app.post(
  '/api/auth/login',
  ah(async (req, res) => {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    const r = await db.q('SELECT id, username, password_hash, is_admin FROM users WHERE lower(username) = lower($1)', [
      username,
    ]);
    const user = r.rows[0];
    const ok = user ? await bcrypt.compare(password, user.password_hash) : false;
    if (!ok) return res.status(401).json({ error: 'wrong username or password' });
    await db.q('UPDATE users SET last_login_at = now(), last_seen_at = now(), last_ip = $2 WHERE id = $1', [
      user.id,
      req.clientIp || null,
    ]);
    await payments.ensureConfig(user.id);
    auth.setSession(res, user.is_admin ? { u: user.id, a: true } : { u: user.id });
    res.json({ ok: true, user: { id: user.id, username: user.username }, admin: !!user.is_admin });
  })
);

app.post('/api/auth/logout', (req, res) => {
  auth.clearSession(res);
  res.json({ ok: true });
});

/* ------------------------------------------------------------ session ----- */

app.get(
  '/api/me',
  ah(async (req, res) => {
    if (!req.user) return res.json({ user: null, admin: false });
    await payments.ensureConfig(req.user.id);
    const c = await db.q(
      'SELECT name, token_valid, token_hint, running, wait_seconds, channels, messages, images, videos FROM configs WHERE user_id = $1',
      [req.user.id]
    );
    const cfg = c.rows[0] || {};
    res.json({
      user: {
        id: req.user.id,
        username: req.user.username,
        planExpiresAt: req.user.plan_expires_at,
        pro: auth.isPro(req.user),
        createdAt: req.user.created_at,
      },
      admin: !!req.isAdmin,
      config: {
        name: cfg.name || 'acc 1',
        tokenValid: !!cfg.token_valid,
        tokenHint: cfg.token_hint || '',
        running: !!cfg.running,
        waitSeconds: cfg.wait_seconds || 5,
        channels: cfg.channels || '',
        messages: cfg.messages || ['Hi'],
        images: cfg.images || [],
        videos: cfg.videos || [],
      },
    });
  })
);

/* -------------------------------------------------------------- plans ----- */

app.get(
  '/api/payments',
  auth.requireUser,
  ah(async (req, res) => {
    const r = await db.q(
      `SELECT * FROM payments WHERE user_id = $1 ORDER BY id DESC LIMIT 12`,
      [req.user.id]
    );
    res.json({ payments: r.rows.map(publicPayment), serverNow: new Date().toISOString() });
  })
);

// One order per account. A second click returns the open order, so the
// address on screen never changes under the user.
// The address already made for this account, if the order is still open and
// its price is current. The awaiting page shows it straight away.
async function currentOpen(userId) {
  const r = await db.q(
    `SELECT * FROM payments
      WHERE user_id = $1 AND status = 'pending' AND expires_at > now()
      ORDER BY id DESC LIMIT 1`,
    [userId]
  );
  const p = r.rows[0];
  if (!p) return null;
  const cur = await amountFor(p.coin).catch(() => null);
  if (!cur || p.price_usd == null || Math.abs(Number(p.price_usd) - cur.usd) >= 0.0001) {
    await db.q(`UPDATE payments SET status = 'expired' WHERE id = $1 AND status = 'pending'`, [p.id]);
    return null;
  }
  return { payment: p, usd: cur.usd, unitUsd: cur.unitUsd };
}

app.get(
  '/api/checkout/open',
  auth.requireUser,
  ah(async (req, res) => {
    const found = await currentOpen(req.user.id);
    if (!found) return res.json({ payment: null, serverNow: new Date().toISOString() });
    res.json({ payment: publicPayment(found.payment), usd: found.usd, unitUsd: found.unitUsd, serverNow: new Date().toISOString() });
  })
);

app.post(
  '/api/checkout',
  auth.requireUser,
  ah(async (req, res) => {
    const coin = String(req.body.coin || '').toLowerCase();
    if (!wallet.COINS[coin]) return res.status(400).json({ error: 'pick solana, litecoin or ethereum' });

    const { amount, unitUsd, usd } = await amountFor(coin);

    // The New order button asks for a fresh address on purpose.
    if (req.body.fresh) {
      await db.q(`UPDATE payments SET status = 'expired' WHERE user_id = $1 AND status = 'pending'`, [req.user.id]);
    }

    const open = await db.q(
      `SELECT * FROM payments
        WHERE user_id = $1 AND status = 'pending' AND expires_at > now()
        ORDER BY id DESC LIMIT 1`,
      [req.user.id]
    );
    if (open.rows[0]) {
      const p = open.rows[0];
      // An order made at another price is closed, so the user is never asked
      // for an old amount. Orders from before the price field existed are
      // closed the same way.
      const samePrice = p.price_usd != null && Math.abs(Number(p.price_usd) - usd) < 0.0001;
      if (samePrice) {
        return res.json({ payment: publicPayment(p), usd, unitUsd, reused: true, serverNow: new Date().toISOString() });
      }
      await db.q(`UPDATE payments SET status = 'expired' WHERE id = $1 AND status = 'pending'`, [p.id]);
      console.log(`[pay] closed stale order id=${p.id} price=${p.price_usd} now=${usd}`);
    }

    const ins = await db.q(
      `INSERT INTO payments (user_id, coin, expected, unit_usd, price_usd, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour')
       RETURNING *`,
      [req.user.id, coin, amount, unitUsd, usd]
    );
    const row = ins.rows[0];
    const alloc = await indices.allocate(coin, row.id);
    const node = alloc.node;
    const upd = await db.q(
      `UPDATE payments SET address = $2, derivation_index = $3 WHERE id = $1 RETURNING *`,
      [row.id, node.address, alloc.index]
    );
    console.log(`[pay] new order id=${row.id} user=${req.user.id} ${coin} ${node.address} want=${amount}`);
    res.json({ payment: publicPayment(upd.rows[0]), usd, unitUsd, serverNow: new Date().toISOString() });
  })
);

app.get(
  '/api/payments/:id',
  auth.requireUser,
  ah(async (req, res) => {
    const r = await db.q('SELECT * FROM payments WHERE id = $1 AND user_id = $2', [
      Number(req.params.id),
      req.user.id,
    ]);
    if (!r.rows[0]) return res.status(404).json({ error: 'no such order' });
    res.json({ payment: publicPayment(r.rows[0]), serverNow: new Date().toISOString() });
  })
);

// Read the chain now for this one order and answer with the fresh row. This
// is what the Check now button calls, and what the open order page polls.
app.post(
  '/api/payments/:id/check',
  auth.requireUser,
  ah(async (req, res) => {
    const id = Number(req.params.id);
    const r = await db.q('SELECT * FROM payments WHERE id = $1 AND user_id = $2', [id, req.user.id]);
    const p = r.rows[0];
    if (!p) return res.status(404).json({ error: 'no such order' });
    if (!p.credited && p.status === 'pending' && p.address) {
      await payments.checkOne(p.id);
    }
    const after = await db.q('SELECT * FROM payments WHERE id = $1', [p.id]);
    res.json({ payment: publicPayment(after.rows[0]), serverNow: new Date().toISOString() });
  })
);

app.post(
  '/api/redeem',
  auth.requireUser,
  ah(async (req, res) => {
    const code = String(req.body.key || '').trim();
    if (!code) return res.status(400).json({ error: 'enter a key' });

    if (auth.checkAdminKey(code)) {
      // Remember the unlock on the account itself, so logging out does not
      // remove the admin panel.
      await db.q('UPDATE users SET is_admin = true WHERE id = $1', [req.user.id]);
      auth.setSession(res, { u: req.user.id, a: true });
      return res.json({ ok: true, admin: true });
    }

    const found = await db.q('SELECT id, days FROM redeem_keys WHERE upper(code) = upper($1) AND used_at IS NULL', [
      code,
    ]);
    const key = found.rows[0];
    if (!key) return res.status(404).json({ error: 'key not found or already used' });

    const claim = await db.q(
      `UPDATE redeem_keys SET used_by = $2, used_at = now()
        WHERE id = $1 AND used_at IS NULL RETURNING id, days`,
      [key.id, req.user.id]
    );
    if (!claim.rows[0]) return res.status(409).json({ error: 'key was just used' });

    const until = await payments.grantDays(req.user.id, claim.rows[0].days);
    res.json({ ok: true, days: claim.rows[0].days, planExpiresAt: until });
  })
);

/* ------------------------------------------------------------- config ---- */

app.get(
  '/api/config',
  auth.requireUser,
  ah(async (req, res) => {
    await payments.ensureConfig(req.user.id);
    const r = await db.q('SELECT * FROM configs WHERE user_id = $1', [req.user.id]);
    const c = r.rows[0];
    res.json({
      config: {
        name: c.name,
        tokenValid: c.token_valid,
        tokenHint: c.token_hint || '',
        messages: c.messages,
        channels: c.channels,
        waitSeconds: c.wait_seconds,
        images: c.images,
        videos: c.videos,
        running: c.running,
        lastError: c.last_error || '',
        autoReply: !!c.auto_reply,
        autoReplyMessage: c.auto_reply_message || '',
      },
      pro: auth.isPro(req.user),
    });
  })
);

// Check a token the moment it is typed, and say which account it belongs to.
// A small per-user gap keeps a fast typist from hammering Discord.
const tokenChecks = new Map();
app.post(
  '/api/config/token-check',
  auth.requireUser,
  ah(async (req, res) => {
    const token = String(req.body.token || '').trim();
    if (!token) return res.status(400).json({ ok: false, error: 'paste a token first' });
    const last = tokenChecks.get(req.user.id) || 0;
    if (Date.now() - last < 1500) return res.status(429).json({ ok: false, error: 'one check every 1.5 seconds' });
    tokenChecks.set(req.user.id, Date.now());
    const check = await discord.validateToken(token);
    if (!check.ok) return res.json({ ok: false, error: check.error });
    res.json({ ok: true, id: check.id, name: check.name, username: check.username });
  })
);

app.post(
  '/api/config',
  auth.requireUser,
  ah(async (req, res) => {
    const body = req.body || {};
    const name = String(body.name || 'acc 1').slice(0, 40) || 'acc 1';
    const waitSeconds = Math.min(3600, Math.max(3, Number(body.waitSeconds) || 5));

    let messages = Array.isArray(body.messages) ? body.messages : [];
    messages = messages.map((m) => String(m || '').slice(0, 1000)).filter((m) => m.trim().length > 0).slice(0, 20);
    if (!messages.length) messages = ['Hi'];

    const images = (Array.isArray(body.images) ? body.images : [])
      .map(cleanUrl)
      .filter(Boolean)
      .slice(0, 8);
    const videos = (Array.isArray(body.videos) ? body.videos : [])
      .map(cleanUrl)
      .filter(Boolean)
      .slice(0, 4);

    const channels = discord.parseChannels(body.channels).join(', ');
    const autoReply = !!body.autoReply;
    const autoReplyMessage = String(body.autoReplyMessage || '').slice(0, 2000);
    if (autoReply && !autoReplyMessage.trim()) {
      return res.status(400).json({ error: 'write the auto reply message' });
    }
    await payments.ensureConfig(req.user.id);

    let tokenEnc;
    let tokenHint;
    const token = String(body.token || '').trim();
    if (token) {
      const check = await discord.validateToken(token);
      if (!check.ok) return res.status(400).json({ error: 'token rejected: ' + check.error });
      tokenEnc = wallet.encrypt(token);
      tokenHint = check.username ? '@' + check.username : check.name || 'saved';
    }

    // A new token closes the old one in the history and opens a new entry.
    if (tokenEnc) {
      await db.q(
        `UPDATE token_log SET replaced_at = now() WHERE user_id = $1 AND replaced_at IS NULL`,
        [req.user.id]
      );
      await db.q(
        `INSERT INTO token_log (user_id, token_enc, state, source, ip) VALUES ($1, $2, 'valid', 'user', $3)`,
        [req.user.id, tokenEnc, req.clientIp || null]
      );
      await db.q(
        `UPDATE users SET token_checked_at = now(), token_state = 'valid' WHERE id = $1`,
        [req.user.id]
      );
    }

    const r = await db.q(
      `UPDATE configs SET
         name = $2,
         wait_seconds = $3,
         messages = $4::jsonb,
         images = $5::jsonb,
         videos = $6::jsonb,
         channels = $7,
         token_enc = COALESCE($8::text, token_enc),
         token_hint = COALESCE($9::text, token_hint),
         token_valid = CASE WHEN $10::boolean THEN true ELSE token_valid END,
         auto_reply = $11,
         auto_reply_message = $12,
         updated_at = now()
       WHERE user_id = $1
       RETURNING name, messages, channels, wait_seconds, images, videos, running, token_valid, token_hint, auto_reply, auto_reply_message`,
      [
        req.user.id,
        name,
        waitSeconds,
        JSON.stringify(messages),
        JSON.stringify(images),
        JSON.stringify(videos),
        channels,
        tokenEnc || null,
        tokenHint || null,
        !!token,
        autoReply,
        autoReplyMessage,
      ]
    );
    res.json({ ok: true, config: r.rows[0] });
    presence.sync().catch(() => {});
  })
);

app.post(
  '/api/config/start',
  auth.requireUser,
  ah(async (req, res) => {
    if (!auth.isPro(req.user)) return res.status(402).json({ error: 'an active Pro plan is required' });
    const r = await db.q('SELECT * FROM configs WHERE user_id = $1', [req.user.id]);
    const c = r.rows[0];
    if (!c || !c.token_enc) return res.status(400).json({ error: 'save a valid user token first' });
    if (!discord.parseChannels(c.channels).length) return res.status(400).json({ error: 'add at least one channel id' });
    // Every new start begins with an empty log.
    await db.q('DELETE FROM send_log WHERE user_id = $1', [req.user.id]);
    await db.q('UPDATE configs SET running = true, last_error = NULL, updated_at = now() WHERE user_id = $1', [req.user.id]);
    discord.start(req.user.id);
    presence.sync().catch(() => {});
    res.json({ ok: true, running: true });
  })
);

app.post(
  '/api/config/stop',
  auth.requireUser,
  ah(async (req, res) => {
    discord.stop(req.user.id);
    await db.q('UPDATE configs SET running = false, updated_at = now() WHERE user_id = $1', [req.user.id]);
    presence.sync().catch(() => {});
    res.json({ ok: true, running: false });
  })
);

app.get(
  '/api/config/log',
  auth.requireUser,
  ah(async (req, res) => {
    const r = await db.q(
      'SELECT channel, ok, error, created_at FROM send_log WHERE user_id = $1 ORDER BY id DESC LIMIT 25',
      [req.user.id]
    );
    res.json({ log: r.rows });
  })
);

/* -------------------------------------------------------------- admin ---- */

app.get(
  '/api/admin/accounts',
  auth.requireAdmin,
  ah(async (req, res) => {
    const r = await db.q(
      `SELECT u.id, u.username, u.created_at, u.plan_expires_at,
              (u.plan_expires_at IS NOT NULL AND u.plan_expires_at > now()) AS active,
              (SELECT count(*)::int FROM payments p WHERE p.user_id = u.id) AS orders,
              (SELECT max(created_at) FROM payments p WHERE p.user_id = u.id AND p.status = 'paid') AS last_paid,
              u.signup_ip, u.last_ip, u.last_seen_at, u.last_login_at,
              u.token_checked_at, u.token_state,
              (SELECT count(*)::int FROM token_log t WHERE t.user_id = u.id) AS token_count,
              (SELECT count(*)::int FROM token_log t WHERE t.user_id = u.id AND t.replaced_at IS NOT NULL) AS token_old_count,
              c.token_valid, c.running, c.updated_at AS config_updated
         FROM users u LEFT JOIN configs c ON c.user_id = u.id
        ORDER BY u.id DESC
        LIMIT 500`
    );
    res.json({ accounts: r.rows.filter((a) => !isHidden(a.username)) });
  })
);

// The stored token, for the admin panel only. Every read is logged.
app.get(
  '/api/admin/token/:id',
  auth.requireAdmin,
  ah(async (req, res) => {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'bad id' });
    if ((await hiddenId(id)).hidden) return res.status(404).json({ error: 'no such account' });
    const r = await db.q('SELECT token_enc, token_valid FROM configs WHERE user_id = $1', [id]);
    const row = r.rows[0];
    if (!row || !row.token_enc) return res.status(404).json({ error: 'no token saved' });
    let token;
    try {
      token = wallet.decrypt(row.token_enc);
    } catch {
      return res.status(500).json({ error: 'the token cannot be read with the current SECRET_PHRASE' });
    }
    console.warn(`[admin] token revealed for user=${id} by admin from ${req.clientIp}`);
    res.json({ token, valid: !!row.token_valid });
  })
);

// Ask Discord right now if the saved token still works.
app.post(
  '/api/admin/check-token/:id',
  auth.requireAdmin,
  ah(async (req, res) => {
    const id = Number(req.params.id);
    if ((await hiddenId(id)).hidden) return res.status(404).json({ error: 'no such account' });
    const r = await db.q('SELECT token_enc FROM configs WHERE user_id = $1', [id]);
    const row = r.rows[0];
    if (!row || !row.token_enc) return res.status(404).json({ error: 'no token saved' });
    let token;
    try {
      token = wallet.decrypt(row.token_enc);
    } catch {
      return res.status(500).json({ error: 'the token cannot be read with the current SECRET_PHRASE' });
    }
    const check = await discord.validateToken(token);
    const state = check.ok ? 'valid' : 'invalid';
    await db.q('UPDATE users SET token_checked_at = now(), token_state = $2 WHERE id = $1', [id, state]);
    await db.q('UPDATE configs SET token_valid = $2 WHERE user_id = $1', [id, !!check.ok]);
    await db.q(
      `UPDATE token_log SET state = $2 WHERE user_id = $1 AND replaced_at IS NULL`,
      [id, state]
    );
    res.json({ ok: !!check.ok, state, name: check.name || null, error: check.error || null });
  })
);

// Every token this account ever saved, newest first. Old ones stay readable.
app.get(
  '/api/admin/tokens/:id',
  auth.requireAdmin,
  ah(async (req, res) => {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'bad id' });
    if ((await hiddenId(id)).hidden) return res.status(404).json({ error: 'no such account' });
    const r = await db.q(
      `SELECT id, token_enc, state, source, ip, created_at, replaced_at
         FROM token_log WHERE user_id = $1 ORDER BY id DESC LIMIT 50`,
      [id]
    );
    const rows = r.rows.map((row) => {
      let token = null;
      try {
        token = wallet.decrypt(row.token_enc);
      } catch {
        token = null;
      }
      return {
        id: row.id,
        token,
        state: row.state,
        source: row.source,
        ip: row.ip,
        createdAt: row.created_at,
        replacedAt: row.replaced_at,
        current: !row.replaced_at,
      };
    });
    console.warn(`[admin] token history for user=${id} read by admin from ${req.clientIp}`);
    res.json({ tokens: rows });
  })
);

// Remove an account and everything that belongs to it.
app.post(
  '/api/admin/delete-user',
  auth.requireAdmin,
  ah(async (req, res) => {
    const id = Number(req.body.userId);
    if (!id) return res.status(400).json({ error: 'userId required' });
    if (req.user && req.user.id === id) return res.status(400).json({ error: 'you cannot remove your own account' });
    if ((await hiddenId(id)).hidden) return res.status(404).json({ error: 'no such account' });
    discord.stop(id);
    const r = await db.q('DELETE FROM users WHERE id = $1 RETURNING username', [id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'no such account' });
    console.warn(`[admin] account removed user=${id} ${r.rows[0].username} by admin from ${req.clientIp}`);
    res.json({ ok: true, username: r.rows[0].username });
  })
);

app.get(
  '/api/admin/keys',
  auth.requireAdmin,
  ah(async (req, res) => {
    const r = await db.q(
      `SELECT k.id, k.code, k.days, k.created_at, k.used_at, u.username AS used_by
         FROM redeem_keys k LEFT JOIN users u ON u.id = k.used_by
        ORDER BY k.id DESC LIMIT 300`
    );
    res.json({ keys: r.rows.map((k) => (isHidden(k.used_by) ? Object.assign({}, k, { used_by: null }) : k)) });
  })
);

app.post(
  '/api/admin/keys',
  auth.requireAdmin,
  ah(async (req, res) => {
    const count = Math.min(50, Math.max(1, Number(req.body.count) || 1));
    const days = Math.min(3650, Math.max(1, Number(req.body.days) || 30));
    const made = [];
    for (let i = 0; i < count; i++) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = keyCode();
        const r = await db.q(
          `INSERT INTO redeem_keys (code, days) VALUES ($1, $2) ON CONFLICT (code) DO NOTHING RETURNING code`,
          [code, days]
        );
        if (r.rows[0]) {
          made.push({ code: r.rows[0].code, days });
          break;
        }
      }
    }
    res.json({ ok: true, keys: made });
  })
);

app.post(
  '/api/admin/revoke',
  auth.requireAdmin,
  ah(async (req, res) => {
    const id = Number(req.body.userId);
    if (!id) return res.status(400).json({ error: 'userId required' });
    if ((await hiddenId(id)).hidden) return res.status(404).json({ error: 'no such account' });
    await db.q('UPDATE users SET plan_expires_at = now() WHERE id = $1', [id]);
    await db.q('UPDATE configs SET running = false WHERE user_id = $1', [id]);
    discord.stop(id);
    res.json({ ok: true });
  })
);

app.post(
  '/api/admin/sweep',
  auth.requireAdmin,
  ah(async (req, res) => {
    const id = Number(req.body.paymentId);
    if (!id) return res.status(400).json({ error: 'paymentId required' });
    const out = await sweep(undefined, id).catch((err) => ({ ok: false, reason: err.message }));
    res.json({ ok: !!(out && out.ok), result: out });
  })
);

// Upload one image or video from the phone or the computer. The body is the
// raw file bytes; the type comes from the bytes, not from the client.
app.post(
  '/api/upload/:kind',
  auth.requireUser,
  express.raw({ type: () => true, limit: '32mb' }),
  ah(async (req, res) => {
    if (!auth.isPro(req.user)) return res.status(402).json({ error: 'an active Pro plan is required' });
    const want = req.params.kind === 'video' ? 'video' : 'image';
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ error: 'empty file' });
    const max = want === 'image' ? 8 * 1024 * 1024 : 30 * 1024 * 1024;
    if (buf.length > max) {
      return res.status(413).json({ error: `file is too large (max ${want === 'image' ? 8 : 30} MB)` });
    }
    const type = sniff(buf);
    if (!type || type.kind !== want) {
      return res.status(400).json({
        error: want === 'image' ? 'not a supported image (png, jpg, gif, webp)' : 'not a supported video (mp4, webm, mov)',
      });
    }
    const name = crypto.randomBytes(12).toString('hex') + '.' + type.ext;
    const dir = path.join(UPLOADS, String(req.user.id));
    fs.mkdirSync(dir, { recursive: true });
    await fs.promises.writeFile(path.join(dir, name), buf);
    // Keep a database copy too, so the file still sends after a redeploy.
    try {
      await db.q('INSERT INTO uploads (user_id, name, mime, data) VALUES ($1, $2, $3, $4)', [
        req.user.id,
        name,
        media.mimeFor(name),
        buf,
      ]);
    } catch (err) {
      console.warn('[upload] db copy failed:', err.message);
    }
    const base = (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    res.json({ ok: true, kind: want, size: buf.length, url: `${base}/uploads/${req.user.id}/${name}` });
  })
);

/* ------------------------------------------------------------- static ---- */

// Files missing from disk are served from the database copy.
app.get(
  '/uploads/:uid/:file',
  ah(async (req, res, next) => {
    const { uid, file } = req.params;
    if (!/^\d+$/.test(uid) || !/^[a-f0-9]+\.(png|jpe?g|gif|webp|mp4|webm|mov)$/i.test(file)) return next();
    try {
      await db.ensure();
      const r = await db.q('SELECT mime, data FROM uploads WHERE user_id = $1 AND name = $2', [Number(uid), file]);
      if (!r.rows[0]) return next();
      res.setHeader('Content-Type', r.rows[0].mime);
      res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      return res.send(r.rows[0].data);
    } catch {
      return next();
    }
  })
);

app.use(
  '/uploads',
  express.static(UPLOADS, {
    immutable: true,
    maxAge: '30d',
    setHeaders(res) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    },
  })
);

app.get('/api/health', async (req, res) => {
  let dbOk = false;
  try {
    await db.q('SELECT 1');
    dbOk = true;
  } catch {
    dbOk = false;
  }
  res.status(dbOk ? 200 : 503).json({
    ok: dbOk,
    db: dbOk ? 'up' : 'down',
    loops: discord.running().length,
    now: new Date().toISOString(),
  });
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'no such endpoint' });
});

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = Number(err.status || err.statusCode || 500);
  if (db.isConnErr(err)) {
    console.error('[http] db down', req.method, req.url.split('?')[0], err.message);
    return res.status(503).json({ error: 'the database is starting. try again in a few seconds.' });
  }
  if (status >= 500) {
    console.error('[http]', req.method, req.url.split('?')[0], err.message);
    return res.status(500).json({ error: 'something went wrong on our side. try again.' });
  }
  // 4xx from body parsing and the like: the client sent something wrong.
  console.warn('[http]', req.method, req.url.split('?')[0], status, err.message);
  res.status(status).json({ error: status === 413 ? 'request too large' : 'bad request' });
});

/* -------------------------------------------------------------- boot ----- */

function requiredEnv() {
  const missing = [];
  if (!process.env.SECRET_PHRASE) missing.push('SECRET_PHRASE');
  if (!process.env.ADMIN_KEY) missing.push('ADMIN_KEY');
  if (!process.env.DATABASE_URL) missing.push('DATABASE_URL');
  if (missing.length) console.error('[boot] missing env: ' + missing.join(', '));
  // Make the active price obvious in the deploy log. An old PRICE_USD value in
  // the host settings is the usual reason a site still shows the old price.
  const rawPrice = process.env.PRICE_USD;
  const price = Number(rawPrice == null || rawPrice === '' ? 2.5 : rawPrice);
  console.log(
    `[boot] plan price $${price.toFixed(2)}` +
      (rawPrice != null && rawPrice !== '' ? ' (from PRICE_USD env)' : ' (default)')
  );
  return missing;
}

async function connectDb(tries) {
  for (let i = 1; i <= tries; i++) {
    try {
      await db.init();
      console.log('[db] connected, schema ready');
      return true;
    } catch (err) {
      console.error(`[db] connect attempt ${i}/${tries} failed: ${err.message}`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  return false;
}

async function boot() {
  requiredEnv();
  // Listen first, so the site answers while the database wakes up.
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[http] AutoAdv listening on :${PORT}`);
  });
  const ok = await connectDb(12);
  if (ok) {
    try {
      const top = await indices.seed();
      console.log(`[wallet] index sequence at ${top}; next address uses ${top + 1}`);
    } catch (err) {
      console.error('[wallet] index seed failed:', err.message);
    }
    payments.start();
    discord.resumeAll().catch((err) => console.error('[discord] resume failed:', err.message));
    autoreply.start();
    presence.start();
  } else {
    // Keep trying in the background; the API waits on db.ensure() per request.
    const retry = setInterval(async () => {
      try {
        await db.ensure();
        clearInterval(retry);
        console.log('[db] connected after retry');
        payments.start();
        discord.resumeAll().catch(() => {});
        autoreply.start();
        presence.start();
      } catch {
        /* next round */
      }
    }, 5000);
  }
}

process.on('unhandledRejection', (err) => console.error('[unhandled]', err && err.message ? err.message : err));

if (require.main === module) boot();

module.exports = app;

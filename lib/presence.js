'use strict';
// Keeps the Discord account online on its own.
// Discord shows a user as online only while a gateway session is open with
// status "online". This module connects the selfbot library's gateway client
// for every Pro account that has a token and is active (message loop running
// or auto reply on), and closes it when the account is idle.
const { q } = require('./db');
const { decrypt } = require('./wallet');

let Client = null;
try {
  Client = require('@trickstarcandina/discordjs-selfbot').Client;
} catch {
  Client = null;
}

const sessions = new Map(); // userId -> { client, hash, since }
const cooldown = new Map(); // userId -> next retry time
let timer = null;
let busy = false;

function enabled() {
  return !!Client && String(process.env.PRESENCE_MODE || 'online').toLowerCase() !== 'off';
}

function hashOf(token) {
  return require('crypto').createHash('sha256').update(String(token)).digest('hex').slice(0, 16);
}

async function offline(userId) {
  const s = sessions.get(userId);
  if (!s) return;
  sessions.delete(userId);
  try {
    await s.client.destroy();
  } catch {
    /* already gone */
  }
}

async function online(userId, token) {
  const hash = hashOf(token);
  const cur = sessions.get(userId);
  if (cur && cur.hash === hash && !cur.client.ws.destroyed) return;
  if (cur) await offline(userId);
  const until = cooldown.get(userId) || 0;
  if (Date.now() < until) return;

  const client = new Client({
    presence: { status: 'online', since: 0, afk: false, activities: [] },
  });
  client.on('error', (err) => console.warn(`[presence] user=${userId} error: ${err && err.message}`));
  client.on('shardError', (err) => console.warn(`[presence] user=${userId} shard error: ${err && err.message}`));
  sessions.set(userId, { client, hash, since: Date.now() });
  try {
    await client.login(token);
    console.log(`[presence] user=${userId} online`);
  } catch (err) {
    await offline(userId);
    // Do not hammer Discord with a bad token: try again in a minute.
    cooldown.set(userId, Date.now() + 60000);
    console.warn(`[presence] user=${userId} login failed: ${(err && err.message) || err}`);
  }
}

async function sync() {
  if (!enabled() || busy) return;
  busy = true;
  try {
    const r = await q(
      `SELECT c.user_id, c.token_enc
         FROM configs c JOIN users u ON u.id = c.user_id
        WHERE c.token_enc IS NOT NULL
          AND (c.running = true OR (c.auto_reply = true AND btrim(c.auto_reply_message) <> ''))
          AND u.plan_expires_at IS NOT NULL AND u.plan_expires_at > now()`
    ).catch(() => ({ rows: [] }));
    const active = new Map();
    for (const row of r.rows) {
      let token;
      try {
        token = decrypt(row.token_enc);
      } catch {
        continue;
      }
      active.set(Number(row.user_id), token);
    }
    for (const userId of Array.from(sessions.keys())) {
      if (!active.has(userId)) await offline(userId);
    }
    for (const [userId, token] of active) {
      await online(userId, token);
    }
  } finally {
    busy = false;
  }
}

function start() {
  if (timer || !enabled()) return;
  const kick = () => {
    sync().catch((err) => console.warn('[presence] sync error:', err.message));
  };
  timer = setInterval(kick, 15000);
  kick();
  console.log('[presence] online status watcher started');
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  for (const userId of Array.from(sessions.keys())) offline(userId);
}

function states() {
  return Array.from(sessions.keys());
}

module.exports = { start, stop, sync, online, offline, states, enabled };

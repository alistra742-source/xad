'use strict';
// Auto reply to new message requests ("message requests" in Discord).
// Every few seconds it lists the account's DM channels. A channel that is a
// pending message request from someone the account never talked to is
// accepted, and the custom text is sent one time. The claim row in
// auto_reply_log is written before the send and is unique per recipient, so
// the same person can never get the auto reply twice.
const { q } = require('./db');
const { decrypt } = require('./wallet');
const selfbot = require('./selfbot');

const POLL_MS = Number(process.env.AUTO_REPLY_POLL_MS || 9000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let timer = null;
let running = false;

function tokenUserId(token) {
  try {
    const id = Buffer.from(String(token).split('.')[0], 'base64').toString('utf8');
    return /^\d{15,22}$/.test(id) ? id : '';
  } catch {
    return '';
  }
}

// One account. Returns how many requests it answered.
async function checkAccount(row) {
  if (!selfbot.available()) return 0;
  let token;
  try {
    token = decrypt(row.token_enc);
  } catch {
    return 0;
  }
  const me = tokenUserId(token);
  const rest = selfbot.restFor(token);
  rest.setToken(token);
  let channels;
  try {
    channels = await rest.get('/users/@me/channels');
  } catch (err) {
    const status = Number((err && err.status) || 0);
    if (status === 401) console.warn(`[autoreply] user=${row.user_id} token rejected`);
    return 0;
  }
  if (!Array.isArray(channels)) return 0;

  const text = String(row.auto_reply_message || '').trim().slice(0, 2000);
  if (!text) return 0;

  let done = 0;
  for (const ch of channels) {
    if (!ch || ch.type !== 1) continue;
    // Only pending requests from someone new. People already talked to are
    // normal DMs (is_message_request false) and are skipped.
    if (ch.is_message_request !== true) continue;
    if (ch.is_spam === true) continue;
    const other = Array.isArray(ch.recipients) && ch.recipients[0];
    if (!other || !other.id || other.id === me || other.bot) continue;

    // Claim first. If this person was claimed before, stop here: never twice.
    let claim;
    try {
      claim = await q(
        `INSERT INTO auto_reply_log (user_id, recipient_id, channel_id, status)
         VALUES ($1, $2, $3, 'pending')
         ON CONFLICT (user_id, recipient_id) DO NOTHING
         RETURNING id`,
        [row.user_id, String(other.id), String(ch.id)]
      );
    } catch (err) {
      console.warn(`[autoreply] user=${row.user_id} claim failed: ${err.message}`);
      continue;
    }
    if (!claim.rows[0]) continue;

    // Accept the request, then send the text once.
    try {
      rest.setToken(token);
      await rest.put(`/channels/${ch.id}/recipients/@me`, { body: { consent_status: 2 } });
      rest.setToken(token);
      const msg = await rest.post(`/channels/${ch.id}/messages`, {
        body: {
          content: text,
          nonce: `${Date.now()}${Math.floor(Math.random() * 1e6)}`,
          tts: false,
          allowed_mentions: { parse: [] },
        },
      });
      await q(`UPDATE auto_reply_log SET status = 'sent' WHERE id = $1`, [claim.rows[0].id]);
      console.log(`[autoreply] user=${row.user_id} replied once to ${other.username || other.id} (${msg && msg.id})`);
      done += 1;
    } catch (err) {
      const status = Number((err && err.status) || 0);
      const note = String((err && err.message) || 'failed').slice(0, 200);
      await q(`UPDATE auto_reply_log SET status = $2 WHERE id = $1`, [claim.rows[0].id, 'failed: ' + note]).catch(() => {});
      console.warn(`[autoreply] user=${row.user_id} reply to ${other.id} failed (${status}): ${note}`);
      if (status === 401) break;
    }
    // Small gap between several new requests, so it does not burst.
    await sleep(1500);
  }
  return done;
}

async function poll() {
  if (running) return;
  running = true;
  try {
    const r = await q(
      `SELECT c.user_id, c.token_enc, c.auto_reply_message
         FROM configs c JOIN users u ON u.id = c.user_id
        WHERE c.auto_reply = true AND c.token_enc IS NOT NULL
          AND u.plan_expires_at IS NOT NULL AND u.plan_expires_at > now()`
    ).catch(() => ({ rows: [] }));
    for (const row of r.rows) {
      try {
        await checkAccount(row);
      } catch (err) {
        console.warn(`[autoreply] user=${row.user_id} error: ${err.message}`);
      }
    }
  } finally {
    running = false;
  }
}

function start() {
  if (timer) return;
  const kick = () => {
    poll().catch((err) => console.warn('[autoreply] poll error:', err.message));
  };
  timer = setInterval(kick, Math.max(3000, POLL_MS));
  setTimeout(kick, 3000);
  console.log(`[autoreply] watching new message requests every ${Math.max(3000, POLL_MS) / 1000}s`);
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, poll, checkAccount, tokenUserId };

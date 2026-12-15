'use strict';
// Message scheduler. Uses a Discord user token through the human layer in
// lib/human.js. Discord calls an account token a self-bot; use it only on an
// account you run yourself.
const { q } = require('./db');
const { decrypt } = require('./wallet');
const human = require('./human');
const browser = require('./browser');
const selfbot = require('./selfbot');
const media = require('./media');

const MIN_WAIT_MS = 3000;

// userId -> { msgIndex, timer, active, startedAt }
const loops = new Map();

function parseChannels(raw) {
  return String(raw || '')
    .split(/[\s,.;|]+/)
    .map((s) => s.trim())
    .filter((s) => /^\d{15,22}$/.test(s))
    .slice(0, 20);
}

const buildPayload = human.buildPayload;
const validateToken = human.validateToken;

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

async function halt(userId, patch, params) {
  stop(userId);
  const sql = 'UPDATE configs SET running = false' + (patch || '') + ' WHERE user_id = $1';
  await q(sql, [userId].concat(params || [])).catch(() => {});
}

// Discord codes that mean the account itself may not send for now.
// 340001/340013: server channels, 340002/340003: DMs, 34xxxx: uploads.
// See https://docs.discord.food/datamining/errors under User Limitations.
const LIMITED_CODES = new Set([
  340001, 340002, 340003, 340004, 340005, 340006, 340007, 340009, 340013, 340014, 340015, 340016, 340017, 340018,
]);
function isLimited(r) {
  return !r.ok && (LIMITED_CODES.has(Number(r.code)) || /limited for the user/i.test(String(r.error || '')));
}

// One pass: every channel gets the current message, in a mixed order,
// each after a typing indicator and a short gap.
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
  const waitMs = Math.max(MIN_WAIT_MS, (Number(cfg.wait_seconds) || 5) * 1000);
  // The pass starts now. The next one starts exactly waitMs after this start,
  // so the send time spent inside a pass does not make the rate drift.
  const passStart = Date.now();

  if (channels.length) {
    const text = messages[state.msgIndex % messages.length];
    // Uploaded files are attached for real, from disk or the database copy.
    const files = await media.filesFor(owner, images.slice(0, 8).concat(videos.slice(0, 4)));
    const payload = buildPayload(text, files);
    const opts = { gapMs: Math.min(4000, Math.max(900, waitMs / Math.max(2, channels.length))), files };
    let results;
    if (browser.enabled()) {
      // Real browser traffic. Falls back to plain HTTP if the browser fails.
      results = await browser.sendAll(token, channels, payload, opts);
      if (results.every((r) => !r.ok && r.status === 0)) {
        console.warn('[discord] browser send failed, using http');
        results = await human.sendAll(token, channels, payload, opts);
      }
    } else if (selfbot.enabled()) {
      // Maintained selfbot library REST client.
      results = await selfbot.sendAll(token, channels, payload, opts);
    } else {
      results = await human.sendAll(token, channels, payload, opts);
    }
    await log(owner, results);
    const bad = results.filter((x) => !x.ok);
    if (bad.length) {
      console.warn(`[discord] user=${owner} ${bad.length}/${results.length} failed: ${bad[0].error}`);
      if (bad.some((x) => x.status === 401)) return halt(owner);
      const limited = bad.find(isLimited);
      if (limited) {
        // Discord limited this account. Do not hammer it: stop and say why.
        const reason = String(limited.error || 'Discord limited sending for this account').slice(0, 300);
        console.warn(`[discord] user=${owner} sending limited by Discord: ${reason}`);
        return halt(owner, ', last_error = $2', [reason]);
      }
    }
    state.msgIndex = (state.msgIndex + 1) % messages.length;
  }

  if (state.active === false) return;
  // Fixed rate, anchored to the pass start. If a pass took longer than the
  // wait rate, the next pass starts at once so no time is lost.
  const delay = Math.max(0, passStart + waitMs - Date.now());
  state.timer = setTimeout(() => {
    tick(owner).catch((err) => {
      console.error(`[discord] loop error user=${owner}: ${err.message}`);
      if (state.active !== false) {
        state.timer = setTimeout(() => tick(owner), waitMs);
        loops.set(owner, state);
      }
    });
  }, delay);
  loops.set(owner, state);
}

function start(userId) {
  stop(userId);
  const owner = Number(userId);
  const state = { msgIndex: 0, timer: null, active: true, startedAt: Date.now() };
  loops.set(owner, state);
  // First pass starts at once when Start is pressed.
  state.timer = setTimeout(() => {
    tick(owner).catch((err) => console.error(`[discord] first pass user=${owner}: ${err.message}`));
  }, 150);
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
  lookLikeUserToken: human.lookLikeUserToken,
  parseChannels,
  buildPayload,
  sendAll: human.sendAll,
  start,
  stop,
  running,
  resumeAll,
  tick,
};

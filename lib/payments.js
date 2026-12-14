'use strict';
const { q } = require('./db');
const { COINS } = require('./wallet');
const { sweep } = require('./sweep');
const chain = require('./chain');

const LTC_API = chain.LTC_API;
const SOL_RPC = chain.SOL_RPC;

let solConn = null;

function sol() {
  if (!solConn) {
    const { Connection } = require('@solana/web3.js');
    solConn = new Connection(SOL_RPC, 'confirmed');
  }
  return solConn;
}

async function json(url, init) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(url, Object.assign({ signal: ctrl.signal }, init || {}));
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} ${typeof body === 'string' ? body.slice(0, 120) : ''}`);
    return body;
  } finally {
    clearTimeout(t);
  }
}

// Total received on an address, in whole coin units.
async function received(coin, address) {
  if (coin === 'ethereum') {
    const { formatEther } = require('ethers');
    return Number(formatEther(await chain.ethBalance(address)));
  }
  if (coin === 'solana') {
    const lamports = await sol().getBalance(new (require('@solana/web3.js').PublicKey)(address));
    return lamports / 1e9;
  }
  if (coin === 'litecoin') {
    const j = await json(`${LTC_API}/address/${encodeURIComponent(address)}`);
    const confirmed = Number((j.chain_stats && j.chain_stats.funded_txo_sum) || 0);
    const mempool = Number((j.mempool_stats && j.mempool_stats.funded_txo_sum) || 0);
    return (confirmed + mempool) / 1e8;
  }
  throw new Error('unknown coin');
}

async function ensureConfig(userId) {
  await q(
    `INSERT INTO configs (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
    [userId]
  );
}

async function grantDays(userId, days) {
  const r = await q(
    `UPDATE users
        SET plan_expires_at =
            GREATEST(COALESCE(plan_expires_at, now()), now()) + make_interval(days => $2)
      WHERE id = $1
      RETURNING plan_expires_at`,
    [userId, Number(days) || 30]
  );
  await ensureConfig(userId);
  return r.rows[0] ? r.rows[0].plan_expires_at : null;
}

async function credit(payment, amount) {
  const upd = await q(
    `UPDATE payments SET credited = true, status = 'paid'
      WHERE id = $1 AND credited = false
      RETURNING *`,
    [payment.id]
  );
  if (!upd.rows.length) return false;
  const expires = await grantDays(payment.user_id, 30);
  console.log(
    `[pay] credited user=${payment.user_id} coin=${payment.coin} amount=${amount == null ? payment.received : amount} plan_until=${new Date(expires).toISOString()}`
  );
  return true;
}

async function one(p) {
  const meta = COINS[p.coin];
  if (!meta || !p.address) return;
  let got;
  try {
    got = await received(p.coin, p.address);
  } catch (err) {
    console.warn(`[pay] balance check failed ${p.coin}/${p.address}: ${err.message}`);
    return;
  }
  const expected = Number(p.expected) || 0;
  if (got > 0) {
    await q('UPDATE payments SET received = $2, last_check = now() WHERE id = $1', [p.id, got]);
  } else {
    await q('UPDATE payments SET last_check = now() WHERE id = $1', [p.id]);
  }
  const paid = expected > 0 && got >= expected * 0.97;
  if (!paid) {
    if (Date.now() > new Date(p.expires_at).getTime() && p.status === 'pending') {
      await q(`UPDATE payments SET status = 'expired' WHERE id = $1 AND status = 'pending'`, [p.id]);
      console.log(`[pay] expired id=${p.id} ${p.coin} ${p.address}`);
    }
    return;
  }
  const fresh = await credit(p, got);
  if (!fresh) return;
  if (process.env.AUTO_SWEEP !== '0') {
    try {
      const res = await sweep(p.coin, p.id);
      await q('UPDATE payments SET swept = $2, sweep_note = $3 WHERE id = $1', [
        p.id,
        !!(res && res.ok),
        (res && (res.txid ? 'tx ' + res.txid : res.reason)) || null,
      ]);
      console.log(`[sweep] payment=${p.id} ${JSON.stringify(res)}`);
    } catch (err) {
      await q('UPDATE payments SET sweep_note = $2 WHERE id = $1', [p.id, String(err.message).slice(0, 200)]);
      console.warn(`[sweep] failed payment=${p.id}: ${err.message}`);
    }
  }
}

let busy = false;
async function tick() {
  if (busy) return;
  busy = true;
  try {
    const r = await q(
      `SELECT id, user_id, coin, address, expected, received, status, credited, expires_at
         FROM payments
        WHERE credited = false AND address <> ''
        ORDER BY id ASC
        LIMIT 200`
    );
    for (const p of r.rows) {
      await one(p);
    }
  } catch (err) {
    console.error('[pay] tick failed:', err.message);
  } finally {
    busy = false;
  }
}

function start(intervalMs) {
  const period = Number(intervalMs || process.env.PAY_POLL_MS || 20000);
  setTimeout(tick, 4000);
  setInterval(tick, Math.max(8000, period));
  console.log(`[pay] watcher running every ${Math.max(8000, period)}ms`);
}

module.exports = { received, tick, start, grantDays, ensureConfig, credit };

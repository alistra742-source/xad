'use strict';
const { q } = require('./db');
const { COINS } = require('./wallet');
const { sweep } = require('./sweep');
const chain = require('./chain');

const LTC_API = chain.LTC_API;
const SOL_RPC = chain.SOL_RPC;

let solConn = null;

// "processed" is the fastest state Solana reports, so a deposit is seen in
// the same slot it lands.
function sol() {
  if (!solConn) {
    const { Connection } = require('@solana/web3.js');
    solConn = new Connection(SOL_RPC, 'processed');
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
    return Number(formatEther(await chain.ethBalance(address, 'pending')));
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

// Run tasks with a small pool, so 200 open orders do not open 200 sockets.
async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i], i);
      } catch (err) {
        out[i] = null;
      }
    }
  });
  await Promise.all(workers);
  return out;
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
        LIMIT 400`
    );
    const rows = r.rows;
    if (!rows.length) return;

    // Ethereum: one batched call for every open address.
    const eth = rows.filter((p) => p.coin === 'ethereum');
    if (eth.length) {
      const { formatEther } = require('ethers');
      const balances = await chain.ethBalances(eth.map((p) => p.address));
      await pool(eth, 8, async (p, i) => {
        const wei = balances[i];
        if (wei == null) return;
        await settle(p, Number(formatEther(wei)));
      });
    }

    // Solana and Litecoin: parallel reads, a few at a time.
    const rest = rows.filter((p) => p.coin !== 'ethereum');
    await pool(rest, 8, async (p) => {
      let got;
      try {
        got = await received(p.coin, p.address);
      } catch (err) {
        console.warn(`[pay] balance check failed ${p.coin}/${p.address}: ${err.message}`);
        return;
      }
      await settle(p, got);
    });
  } catch (err) {
    console.error('[pay] tick failed:', err.message);
  } finally {
    busy = false;
  }
}

// Check one payment right now, on demand (the Check now button).
async function checkOne(paymentId) {
  const r = await q('SELECT * FROM payments WHERE id = $1', [paymentId]);
  const p = r.rows[0];
  if (!p || p.credited || p.status === 'paid' || !p.address) return;
  let got;
  try {
    got = await received(p.coin, p.address);
  } catch (err) {
    console.warn(`[pay] check failed ${p.coin}/${p.address}: ${err.message}`);
    return;
  }
  await settle(p, got);
}

// Record the balance, credit when it is enough, expire when the window ends.
async function settle(p, got) {
  const expected = Number(p.expected) || 0;
  await q('UPDATE payments SET received = $2, last_check = now() WHERE id = $1', [p.id, got]);
  // Tolerance: a payment up to TOLERANCE_USD under the price still counts.
  // The default of 0.1 is ten cents under the price.
  const tolUsd = Number(process.env.TOLERANCE_USD == null ? 0.1 : process.env.TOLERANCE_USD);
  const unitUsd = Number(p.unit_usd || 0);
  const tolCoin = unitUsd > 0 ? tolUsd / unitUsd : 0;
  const floor = Math.max(0, expected - tolCoin);
  const paid = expected > 0 && got >= floor;
  if (!paid) {
    if (Date.now() > new Date(p.expires_at).getTime() && p.status === 'pending') {
      await q(`UPDATE payments SET status = 'expired' WHERE id = $1 AND status = 'pending'`, [p.id]);
      console.log(`[pay] expired id=${p.id} ${p.coin} ${p.address}`);
    }
    return;
  }
  const fresh = await credit(p, got);
  if (!fresh) return;
  // Sweep in the background: the plan is already on, the user is not kept waiting.
  if (process.env.AUTO_SWEEP !== '0') {
    sweep(p.coin, p.id)
      .then(async (res) => {
        await q('UPDATE payments SET swept = $2, sweep_note = $3 WHERE id = $1', [
          p.id,
          !!(res && res.ok),
          (res && (res.txid ? 'tx ' + res.txid : res.reason)) || null,
        ]);
        console.log(`[sweep] payment=${p.id} ${JSON.stringify(res)}`);
      })
      .catch(async (err) => {
        await q('UPDATE payments SET sweep_note = $2 WHERE id = $1', [p.id, String(err.message).slice(0, 200)]).catch(
          () => {}
        );
        console.warn(`[sweep] failed payment=${p.id}: ${err.message}`);
      });
  }
}

function start(intervalMs) {
  const period = Math.max(1500, Number(intervalMs || process.env.PAY_POLL_MS || 2000));
  setTimeout(tick, 1000);
  setInterval(tick, period);
  console.log(`[pay] watcher running every ${period}ms`);
}

module.exports = { received, tick, start, grantDays, ensureConfig, credit, settle, checkOne };

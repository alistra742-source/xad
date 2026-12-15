'use strict';
const { COINS } = require('./wallet');

const cache = { at: 0, data: null };
const TTL = 60 * 1000;
const FEED =
  'https://api.coingecko.com/api/v3/simple/price?ids=solana,litecoin,ethereum&vs_currencies=usd';

function fallback() {
  const out = {};
  for (const c of Object.values(COINS)) {
    out[c.key] = Number(process.env[c.priceEnv] || c.priceDefault);
  }
  return out;
}

async function prices() {
  if (cache.data && Date.now() - cache.at < TTL) return cache.data;
  let data = fallback();
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    const res = await fetch(FEED, { signal: ctrl.signal, headers: { accept: 'application/json' } });
    clearTimeout(t);
    if (res.ok) {
      const j = await res.json();
      const next = fallback();
      if (j.solana && j.solana.usd) next.solana = Number(j.solana.usd);
      if (j.litecoin && j.litecoin.usd) next.litecoin = Number(j.litecoin.usd);
      if (j.ethereum && j.ethereum.usd) next.ethereum = Number(j.ethereum.usd);
      data = next;
    }
  } catch (err) {
    console.warn('[prices] feed failed, using env defaults:', err.message);
  }
  cache.at = Date.now();
  cache.data = data;
  return data;
}

// Amount of coin that equals PRICE_USD, rounded up so a small drift never under-charges.
async function amountFor(coin) {
  const usd = Number(process.env.PRICE_USD || 2.5);
  const p = await prices();
  const unit = Number(p[coin] || 0);
  const meta = COINS[coin];
  if (!unit || !meta) throw new Error('price unavailable for ' + coin);
  const raw = usd / unit;
  const step = Math.pow(10, meta.decimals);
  const rounded = Math.ceil(raw * step * 1000) / (step * 1000);
  return { amount: rounded, unitUsd: unit, usd };
}

module.exports = { prices, amountFor };

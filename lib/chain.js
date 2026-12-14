'use strict';
// Chain endpoints. Public ETH RPCs are flaky, so try a list in order.
const ETH_RPCS = String(
  process.env.ETH_RPC ||
    'https://ethereum.publicnode.com,https://eth.drpc.org,https://eth-mainnet.public.blastapi.io'
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const SOL_RPC = process.env.SOL_RPC || 'https://api.mainnet-beta.solana.com';
const LTC_API = (process.env.LTC_API || 'https://litecoinspace.org/api').replace(/\/+$/, '');

let preferred = null;

async function rpc(url, method, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params || [] }),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`${method} HTTP ${res.status}`);
  const j = await res.json();
  if (j.error) throw new Error(`${method}: ${j.error.message || 'rpc error'}`);
  return j.result;
}

// "pending" counts a payment the moment it enters the mempool, so a deposit
// is seen before the block is mined. "latest" is the fallback.
async function ethBalance(address, tag) {
  const order = preferred ? [preferred, ...ETH_RPCS.filter((u) => u !== preferred)] : ETH_RPCS;
  let lastErr = null;
  for (const url of order) {
    for (const t of [tag || 'pending', 'latest']) {
      try {
        const hex = await rpc(url, 'eth_getBalance', [address, t]);
        preferred = url;
        return BigInt(hex);
      } catch (err) {
        lastErr = err;
      }
    }
  }
  throw lastErr || new Error('no working ETH RPC');
}

// Many balances in one HTTP call. Falls back to single reads on failure.
async function ethBalances(addresses) {
  const list = addresses.filter(Boolean);
  if (!list.length) return [];
  const url = preferred || ETH_RPCS[0];
  try {
    const body = list.map((a, i) => ({
      jsonrpc: '2.0',
      id: i + 1,
      method: 'eth_getBalance',
      params: [a, 'pending'],
    }));
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) throw new Error(`batch HTTP ${res.status}`);
    const rows = await res.json();
    if (!Array.isArray(rows)) throw new Error('batch reply is not a list');
    const out = new Array(list.length).fill(null);
    for (const row of rows) {
      const i = Number(row.id) - 1;
      if (i >= 0 && i < out.length && typeof row.result === 'string') out[i] = BigInt(row.result);
    }
    return out;
  } catch {
    return Promise.all(list.map((a) => ethBalance(a).catch(() => null)));
  }
}

async function pickEth() {
  if (preferred) return preferred;
  for (const url of ETH_RPCS) {
    try {
      await rpc(url, 'eth_blockNumber', []);
      preferred = url;
      return url;
    } catch {
      /* next */
    }
  }
  return ETH_RPCS[0];
}

module.exports = { ETH_RPCS, SOL_RPC, LTC_API, rpc, ethBalance, ethBalances, pickEth };

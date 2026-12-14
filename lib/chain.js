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

async function ethBalance(address) {
  let lastErr = null;
  for (const url of ETH_RPCS) {
    try {
      const hex = await rpc(url, 'eth_getBalance', [address, 'latest']);
      preferred = url;
      return BigInt(hex);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('no working ETH RPC');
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

module.exports = { ETH_RPCS, SOL_RPC, LTC_API, rpc, ethBalance, pickEth };

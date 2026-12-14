'use strict';
// Treasury sweeps: move a deposit from its derived address to the operator wallet.
const { q } = require('./db');
const { COINS, derive } = require('./wallet');
const chain = require('./chain');

const LTC_API = chain.LTC_API;
const SOL_RPC = chain.SOL_RPC;

const LTC_NETWORK = {
  messagePrefix: '\x19Litecoin Signed Message:\n',
  bech32: 'ltc',
  bip32: { public: 0x0488b21e, private: 0x0488ade4 },
  pubKeyHash: 0x30,
  scriptHash: 0x32,
  wif: 0xb0,
};

async function sweepEth(priv, treasury) {
  const { Wallet, JsonRpcProvider, formatEther } = require('ethers');
  const url = await chain.pickEth();
  const provider = new JsonRpcProvider(url, undefined, { staticNetwork: true });
  const w = new Wallet('0x' + Buffer.from(priv).toString('hex'), provider);
  const bal = await provider.getBalance(w.address);
  const fd = await provider.getFeeData();
  const maxFee = fd.maxFeePerGas || fd.gasPrice || 0n;
  const tip = fd.maxPriorityFeePerGas || 0n;
  const cost = maxFee * 21000n;
  if (bal <= cost) return { ok: false, reason: `balance ${formatEther(bal)} ETH not above fee` };
  const value = bal - cost;
  // EIP-1559 with a higher tip, so the sweep lands in the next block.
  const tx = await w.sendTransaction({
    to: treasury,
    value,
    gasLimit: 21000n,
    maxFeePerGas: maxFee,
    maxPriorityFeePerGas: tip > 0n ? tip * 2n : undefined,
  });
  return { ok: true, txid: tx.hash };
}

async function sweepSol(priv, treasury) {
  const web3 = require('@solana/web3.js');
  const conn = new web3.Connection(SOL_RPC, 'confirmed');
  const from = web3.Keypair.fromSecretKey(Buffer.from(priv));
  const to = new web3.PublicKey(treasury);
  const bal = await conn.getBalance(from.publicKey);
  const fee = 5000;
  if (bal <= fee + 1000) return { ok: false, reason: `balance ${bal} lamports too small` };
  const tx = new web3.Transaction().add(
    web3.SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports: bal - fee })
  );
  const sig = await web3.sendAndConfirmTransaction(conn, tx, [from], { commitment: 'confirmed', maxRetries: 5 });
  return { ok: true, txid: sig };
}

async function sweepLtc(priv, pub, treasury) {
  const btc = require('bitcoinjs-lib');
  const { secp256k1 } = require('@noble/curves/secp256k1');
  const from = btc.payments.p2pkh({
    pubkey: Buffer.from(pub),
    network: LTC_NETWORK,
  }).address;

  const res = await fetch(`${LTC_API}/address/${from}/utxo`, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`utxo HTTP ${res.status}`);
  const all = await res.json();
  const utxos = (all || []).filter((u) => u && u.status && u.status.confirmed);
  if (!utxos.length) return { ok: false, reason: 'no confirmed utxos' };

  let rate = 2;
  try {
    const fr = await fetch(`${LTC_API}/fee-estimates`, { signal: AbortSignal.timeout(8000) });
    if (fr.ok) {
      const j = await fr.json();
      rate = Math.max(2, Math.ceil(Number(j['2'] || j['3'] || j['6'] || 2)));
    }
  } catch {
    /* keep default rate */
  }

  const psbt = new btc.Psbt({ network: LTC_NETWORK });
  let total = 0;
  for (const u of utxos) {
    const hexRes = await fetch(`${LTC_API}/tx/${u.txid}/hex`, { signal: AbortSignal.timeout(10000) });
    if (!hexRes.ok) throw new Error(`tx hex HTTP ${hexRes.status}`);
    const hex = (await hexRes.text()).trim();
    psbt.addInput({ hash: u.txid, index: u.vout, nonWitnessUtxo: Buffer.from(hex, 'hex') });
    total += Number(u.value);
  }
  const vsize = 10 + utxos.length * 148 + 34;
  const fee = vsize * rate;
  if (total <= fee + 20000) return { ok: false, reason: `value ${total} sats below fee ${fee}` };

  psbt.addOutput({ address: treasury, value: total - fee });

  const signer = {
    publicKey: Buffer.from(pub),
    sign(hash) {
      const sig = secp256k1.sign(Buffer.from(hash), Buffer.from(priv));
      const raw = sig.toCompactRawBytes ? sig.toCompactRawBytes() : sig;
      return Buffer.from(raw);
    },
  };
  utxos.forEach((_, i) => psbt.signInput(i, signer));
  psbt.finalizeAllInputs();
  const raw = psbt.extractTransaction().toHex();

  const sent = await fetch(`${LTC_API}/tx`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: raw,
    signal: AbortSignal.timeout(15000),
  });
  const txid = (await sent.text()).trim();
  if (!sent.ok) throw new Error(`broadcast HTTP ${sent.status}: ${txid.slice(0, 120)}`);
  return { ok: true, txid };
}

// Sweep one payment. The private key is re-derived from the seed and never stored.
async function sweep(coin, paymentId) {
  const r = await q(`SELECT * FROM payments WHERE id = $1`, [paymentId]);
  const p = r.rows[0];
  if (!p) return { ok: false, reason: 'payment not found' };
  if (p.swept) return { ok: true, reason: 'already swept' };
  const meta = COINS[p.coin];
  if (!meta) return { ok: false, reason: 'unknown coin' };

  const idx =
    p.derivation_index != null
      ? Number(p.derivation_index)
      : p.id + Number(process.env.WALLET_INDEX_OFFSET || 0);
  const node = derive(p.coin, idx);
  if (node.address !== p.address) return { ok: false, reason: 'derived address mismatch' };

  try {
    if (p.coin === 'ethereum') return await sweepEth(node.privateKey, meta.treasury);
    if (p.coin === 'solana') return await sweepSol(node.privateKey, meta.treasury);
    if (p.coin === 'litecoin') return await sweepLtc(node.privateKey, node.publicKey, meta.treasury);
    return { ok: false, reason: 'unsupported coin' };
  } catch (err) {
    return { ok: false, reason: String(err && err.message ? err.message : err).slice(0, 200) };
  }
}

module.exports = { sweep };

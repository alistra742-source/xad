'use strict';
const crypto = require('crypto');
const bip39 = require('bip39');
const bs58 = require('bs58');
const { HDNodeWallet } = require('ethers');
const { derivePath } = require('ed25519-hd-key');
const { Keypair } = require('@solana/web3.js');
const { sha256 } = require('@noble/hashes/sha256');
const { ripemd160 } = require('@noble/hashes/ripemd160');
const { secp256k1 } = require('@noble/curves/secp256k1');

const COINS = {
  solana: {
    key: 'solana',
    label: 'Solana',
    ticker: 'SOL',
    decimals: 9,
    treasury:
      process.env.SOL_TREASURY || '7MppVDey86D7L5exPKUwgc5n9PKd711pYLGM9Y7uNkhn',
    priceEnv: 'PRICE_SOL',
    priceDefault: 200,
  },
  litecoin: {
    key: 'litecoin',
    label: 'Litecoin',
    ticker: 'LTC',
    decimals: 8,
    treasury:
      process.env.LTC_TREASURY || 'LYpscJxcbnrSSTDRGo3jmKi6LeCEagoyMD',
    priceEnv: 'PRICE_LTC',
    priceDefault: 120,
  },
  ethereum: {
    key: 'ethereum',
    label: 'Ethereum',
    ticker: 'ETH',
    decimals: 18,
    treasury:
      process.env.ETH_TREASURY || '0xBcc3B15153dBf4C6972b7cCc3509c3FDB978e39d',
    priceEnv: 'PRICE_ETH',
    priceDefault: 3000,
  },
};

function phrase() {
  const p = (process.env.SECRET_PHRASE || '').trim();
  if (!p) throw new Error('SECRET_PHRASE is not set');
  return p;
}

function bs58Check(version, payload) {
  const body = Buffer.concat([Buffer.from([version]), Buffer.from(payload)]);
  const check = sha256(sha256(body)).slice(0, 4);
  return bs58.encode(Buffer.concat([body, Buffer.from(check)]));
}

function hash160(buf) {
  return ripemd160(sha256(buf));
}

// secp256k1 key material at a BIP44 path, shared by ETH and LTC.
function secpNode(coinType, index) {
  const path = `m/44'/${coinType}'/0'/0/${index}`;
  const wallet = HDNodeWallet.fromPhrase(phrase(), '', path);
  const priv = Buffer.from(wallet.privateKey.replace(/^0x/, ''), 'hex');
  const pub = Buffer.from(secp256k1.getPublicKey(priv, true));
  return { path, priv, pub, address: wallet.address };
}

function derive(coin, index) {
  const meta = COINS[coin];
  if (!meta) throw new Error('unknown coin: ' + coin);
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= 0x80000000) throw new Error('bad index');

  if (coin === 'ethereum') {
    const n = secpNode(60, i);
    return { coin, address: n.address, path: n.path, privateKey: n.priv };
  }
  if (coin === 'litecoin') {
    const n = secpNode(2, i);
    return { coin, address: bs58Check(0x30, hash160(n.pub)), path: n.path, privateKey: n.priv, publicKey: n.pub };
  }
  // solana: m/44'/501'/<index>'/0'
  const seed = bip39.mnemonicToSeedSync(phrase());
  const d = derivePath(`m/44'/501'/${i}'/0'`, seed.toString('hex'));
  const kp = Keypair.fromSeed(d.key);
  return {
    coin,
    address: kp.publicKey.toBase58(),
    path: `m/44'/501'/${i}'/0'`,
    privateKey: Buffer.from(kp.secretKey),
    publicKey: Buffer.from(kp.publicKey.toBytes()),
  };
}

// Small AES-256-GCM helper for the stored scheduler token.
function tokenKey() {
  return crypto.createHash('sha256').update('xad-token|' + phrase()).digest();
}

function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', tokenKey(), iv);
  const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}

function decrypt(blob) {
  const raw = Buffer.from(String(blob), 'base64');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const data = raw.subarray(28);
  const d = crypto.createDecipheriv('aes-256-gcm', tokenKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

module.exports = { COINS, derive, encrypt, decrypt, phrase };

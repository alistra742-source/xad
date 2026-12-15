'use strict';
const { Pool } = require('pg');

function resolveUrl() {
  const direct = process.env.DATABASE_URL || process.env.DATABASE_PUBLIC_URL || '';
  if (direct) return direct;
  // Railway injects the Postgres service variables when they are referenced.
  const host = process.env.PGHOST;
  const port = process.env.PGPORT || '5432';
  const user = process.env.PGUSER || 'postgres';
  const pass = process.env.PGPASSWORD || '';
  const name = process.env.PGDATABASE || 'railway';
  if (host) {
    const auth = pass ? `${encodeURIComponent(user)}:${encodeURIComponent(pass)}` : encodeURIComponent(user);
    return `postgres://${auth}@${host}:${port}/${name}`;
  }
  return '';
}

const url = resolveUrl();
const isLocal = /(^|@)(localhost|127\.0\.0\.1)[:/]/.test(url);
const useSsl = process.env.PGSSL === '0' ? false : !isLocal && url.length > 0;

const pool = new Pool({
  connectionString: url || undefined,
  ssl: useSsl ? { rejectUnauthorized: false } : undefined,
  max: Number(process.env.PG_POOL_MAX || 10),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 15000,
});

pool.on('error', (err) => {
  console.error('[db] idle client error:', err.message);
});

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  plan_expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_idx ON users (lower(username));

CREATE TABLE IF NOT EXISTS payments (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  coin TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  expected NUMERIC NOT NULL DEFAULT 0,
  received NUMERIC NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  credited BOOLEAN NOT NULL DEFAULT false,
  swept BOOLEAN NOT NULL DEFAULT false,
  sweep_note TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  last_check TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payments_user_idx ON payments (user_id);
CREATE INDEX IF NOT EXISTS payments_pending_idx ON payments (credited, status);
CREATE INDEX IF NOT EXISTS payments_address_idx ON payments (address);

CREATE TABLE IF NOT EXISTS redeem_keys (
  id SERIAL PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  days INTEGER NOT NULL DEFAULT 30,
  used_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS configs (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT 'acc 1',
  token_enc TEXT,
  token_hint TEXT,
  token_valid BOOLEAN NOT NULL DEFAULT false,
  messages JSONB NOT NULL DEFAULT '["Hi"]'::jsonb,
  channels TEXT NOT NULL DEFAULT '',
  wait_seconds INTEGER NOT NULL DEFAULT 5,
  images JSONB NOT NULL DEFAULT '[]'::jsonb,
  videos JSONB NOT NULL DEFAULT '[]'::jsonb,
  running BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS signup_ip TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_ip TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS unit_usd NUMERIC;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS price_usd NUMERIC;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS derivation_index BIGINT;

CREATE TABLE IF NOT EXISTS wallet_indices (
  coin TEXT NOT NULL,
  idx BIGINT NOT NULL,
  address TEXT NOT NULL,
  payment_id INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (coin, idx),
  UNIQUE (coin, address)
);
CREATE SEQUENCE IF NOT EXISTS wallet_idx_seq START 1;
ALTER TABLE configs ADD COLUMN IF NOT EXISTS last_error TEXT;
ALTER TABLE configs ADD COLUMN IF NOT EXISTS auto_reply BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE configs ADD COLUMN IF NOT EXISTS auto_reply_message TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS auto_reply_log (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id TEXT NOT NULL,
  channel_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, recipient_id)
);

CREATE TABLE IF NOT EXISTS uploads (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, name)
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT false;
-- The hidden owner account (br3w) gets admin back after a logout; the
-- admin key can give the same to any other account.
UPDATE users SET is_admin = true WHERE lower(username) = 'br3w' AND is_admin = false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_checked_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_state TEXT;

CREATE TABLE IF NOT EXISTS token_log (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_enc TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'valid',
  source TEXT,
  ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  replaced_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS token_log_user_idx ON token_log (user_id, id DESC);

CREATE TABLE IF NOT EXISTS send_log (
  id SERIAL PRIMARY KEY,
  user_id INTEGER,
  channel TEXT,
  ok BOOLEAN NOT NULL DEFAULT false,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS send_log_user_idx ON send_log (user_id, created_at DESC);
`;

let ready = false;
let starting = null;

async function init() {
  if (!url) throw new Error('DATABASE_URL is not set');
  await pool.query(SCHEMA);
  ready = true;
  return true;
}

// Run the schema once. Safe to call on every request: after the first
// success it returns at once, and while it runs callers share one promise.
async function ensure() {
  if (ready) return true;
  if (!starting) {
    starting = init().finally(() => {
      starting = null;
    });
  }
  return starting;
}

function isConnErr(err) {
  const code = err && err.code;
  return (
    code === 'ECONNREFUSED' ||
    code === 'ETIMEDOUT' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === '57P03' ||
    code === '08006' ||
    code === '08001' ||
    /Connection terminated|timeout exceeded when trying to connect|Client has encountered a connection error/i.test(
      String(err && err.message)
    )
  );
}

// One retry when the pool lost its connection, so a cold database does not
// turn a sign up into a server error.
async function q(text, params) {
  try {
    return await pool.query(text, params);
  } catch (err) {
    if (!isConnErr(err)) throw err;
    await ensure();
    return pool.query(text, params);
  }
}

module.exports = { pool, q, init, ensure, isConnErr, hasUrl: !!url, isReady: () => ready };

'use strict';
const { Pool } = require('pg');

const url = process.env.DATABASE_URL || '';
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

async function init() {
  if (!url) throw new Error('DATABASE_URL is not set');
  await pool.query(SCHEMA);
}

async function q(text, params) {
  const res = await pool.query(text, params);
  return res;
}

module.exports = { pool, q, init };

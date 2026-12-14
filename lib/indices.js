'use strict';
// Derivation index allocator. Each payment gets its own index from a Postgres
// sequence, and the address is recorded. The same address is never handed out
// twice for the same coin, even after rows are removed or the table is reset.
const { q } = require('./db');
const { derive } = require('./wallet');

function offset() {
  return Number(process.env.WALLET_INDEX_OFFSET || 0);
}

// Record the index of every old payment that used the old formula
// (payment id + offset) and move the sequence above the highest used index.
async function seed() {
  const off = offset();
  const r = await q(
    `SELECT id, coin, address, derivation_index FROM payments
      WHERE address <> '' AND derivation_index IS NULL ORDER BY id ASC`
  );
  let top = off;
  for (const p of r.rows) {
    const idx = Number(p.id) + off;
    await q('UPDATE payments SET derivation_index = $2 WHERE id = $1', [p.id, idx]);
    await q(
      `INSERT INTO wallet_indices (coin, idx, address, payment_id) VALUES ($1, $2, $3, $4)
        ON CONFLICT DO NOTHING`,
      [p.coin, idx, p.address, p.id]
    );
    if (idx > top) top = idx;
  }
  const m = await q('SELECT COALESCE(MAX(idx), 0)::bigint AS m FROM wallet_indices');
  top = Math.max(top, Number(m.rows[0].m) || 0);
  await q(`SELECT setval('wallet_idx_seq', $1, true)`, [top]);
  return top;
}

// Next free index for this coin. A taken address is skipped and the next
// index is tried, so a collision can never produce a repeated address.
async function allocate(coin, paymentId) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const n = await q(`SELECT nextval('wallet_idx_seq') AS n`);
    const idx = Number(n.rows[0].n);
    const node = derive(coin, idx);
    try {
      await q(
        `INSERT INTO wallet_indices (coin, idx, address, payment_id) VALUES ($1, $2, $3, $4)`,
        [coin, idx, node.address, paymentId]
      );
      return { index: idx, node };
    } catch (err) {
      if (err.code === '23505') continue;
      throw err;
    }
  }
  throw new Error('could not find a free address index');
}

module.exports = { seed, allocate, offset };

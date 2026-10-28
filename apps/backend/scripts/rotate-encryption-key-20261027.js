/**
 * SECURITY: Encryption key rotation — 2026-10-27
 *
 * Rotates AES-256-CBC encrypted fields in x_accounts + payments tables.
 * Run ONCE, then update ENCRYPTION_KEY in .env.production and redeploy.
 *
 * Usage:
 *   docker run --rm --env-file /opt/pnptvapp/.env.production \
 *     -e OLD_ENCRYPTION_KEY="..." \
 *     -e NEW_ENCRYPTION_KEY="..." \
 *     --network pnptvapp_default \
 *     pnptvapp-pnptv-bot node apps/backend/scripts/rotate-encryption-key-20261027.js
 */

'use strict';
const crypto = require('crypto');
const { Pool } = require('pg');

const OLD_KEY = process.env.OLD_ENCRYPTION_KEY;
const NEW_KEY = process.env.NEW_ENCRYPTION_KEY;

if (!OLD_KEY || !/^[0-9a-fA-F]{64}$/.test(OLD_KEY)) {
  console.error('OLD_ENCRYPTION_KEY must be 64 hex chars'); process.exit(1);
}
if (!NEW_KEY || !/^[0-9a-fA-F]{64}$/.test(NEW_KEY)) {
  console.error('NEW_ENCRYPTION_KEY must be 64 hex chars'); process.exit(1);
}

const pool = new Pool({
  host: process.env.POSTGRES_HOST || 'pg-pnptv',
  port: parseInt(process.env.POSTGRES_PORT || '5432'),
  user: process.env.POSTGRES_USER || 'pnptvbot',
  password: process.env.POSTGRES_PASSWORD,
  database: process.env.POSTGRES_DATABASE || 'pnptvbot',
  ssl: false,
});

function makeKey(hex) {
  return crypto.createHash('sha256').update(hex).digest();
}

function decrypt(ciphertext, hexKey) {
  if (!ciphertext) return null;
  try {
    const key = makeKey(hexKey);
    const [ivHex, enc] = ciphertext.split(':');
    if (!ivHex || !enc) return null;
    const iv = Buffer.from(ivHex, 'hex');
    const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
    let out = decipher.update(enc, 'hex', 'utf8');
    out += decipher.final('utf8');
    return out;
  } catch {
    return null;
  }
}

function encrypt(plaintext, hexKey) {
  const key = makeKey(hexKey);
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  let enc = cipher.update(plaintext, 'utf8', 'hex');
  enc += cipher.final('hex');
  return `${iv.toString('hex')}:${enc}`;
}

function reEncrypt(ciphertext, oldKey, newKey) {
  if (!ciphertext) return null;
  const plain = decrypt(ciphertext, oldKey);
  if (plain === null) {
    console.warn('  !! Could not decrypt — skipping this field');
    return ciphertext; // leave unchanged rather than corrupt
  }
  return encrypt(plain, newKey);
}

async function rotateXAccounts(client) {
  const { rows } = await client.query(
    `SELECT account_id, encrypted_access_token, encrypted_refresh_token, encrypted_access_token_secret
     FROM x_accounts
     WHERE encrypted_access_token IS NOT NULL`
  );
  console.log(`x_accounts: rotating ${rows.length} rows…`);
  let ok = 0, skipped = 0;
  for (const row of rows) {
    const newAccess = reEncrypt(row.encrypted_access_token, OLD_KEY, NEW_KEY);
    const newRefresh = reEncrypt(row.encrypted_refresh_token, OLD_KEY, NEW_KEY);
    const newSecret = reEncrypt(row.encrypted_access_token_secret, OLD_KEY, NEW_KEY);
    if (
      newAccess === row.encrypted_access_token &&
      newRefresh === row.encrypted_refresh_token &&
      newSecret === row.encrypted_access_token_secret
    ) {
      skipped++;
      continue;
    }
    await client.query(
      `UPDATE x_accounts
       SET encrypted_access_token = $1,
           encrypted_refresh_token = $2,
           encrypted_access_token_secret = $3
       WHERE account_id = $4`,
      [newAccess, newRefresh, newSecret, row.account_id]
    );
    ok++;
  }
  console.log(`  ✓ ${ok} rotated, ${skipped} skipped (decrypt failed — unchanged)`);
}

async function rotatePayments(client) {
  const { rows } = await client.query(
    `SELECT id, encrypted_data FROM payments WHERE encrypted_data IS NOT NULL`
  );
  console.log(`payments: rotating ${rows.length} rows…`);
  let ok = 0, skipped = 0;
  for (const row of rows) {
    const newData = reEncrypt(row.encrypted_data, OLD_KEY, NEW_KEY);
    if (newData === row.encrypted_data) { skipped++; continue; }
    await client.query(
      `UPDATE payments SET encrypted_data = $1 WHERE id = $2`,
      [newData, row.id]
    );
    ok++;
  }
  console.log(`  ✓ ${ok} rotated, ${skipped} skipped`);
}

async function main() {
  console.log('=== Encryption key rotation ===');
  console.log(`OLD key: ${OLD_KEY.slice(0, 8)}…`);
  console.log(`NEW key: ${NEW_KEY.slice(0, 8)}…`);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await rotateXAccounts(client);
    await rotatePayments(client);
    await client.query('COMMIT');
    console.log('\n✅ Rotation committed. Now update ENCRYPTION_KEY in .env.production and redeploy.');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('\n❌ ROLLBACK — no changes written:', err.message);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch(err => { console.error(err); process.exit(1); });

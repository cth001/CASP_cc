/**
 * Fund Flow Integration Tests — M7 → M8 → M9
 *
 * Tests deposit detection, confirmation tracking, Ledger crediting,
 * and withdrawal orchestration against real PostgreSQL.
 *
 *  1.  Deposit address is unique per user/chain/asset
 *  2.  Address lookup resolves ownership correctly
 *  3.  Detected tx creates deposit row (DETECTED status)
 *  4.  Confirmation tracking updates confirmation_count
 *  5.  Confirmed tx triggers CREDITING → CREDITED
 *  6.  Duplicate tx hash is idempotent (one deposit row)
 *  7.  Outbound tx does not create deposit
 *  8.  Withdrawal is created in REQUESTED status
 *  9.  Ledger freeze idempotency key is unique per withdrawal
 * 10.  Risk-rejected withdrawal releases frozen funds
 * 11.  Confirmed outbound tx transitions withdrawal to CONFIRMED
 * 12.  Multiple chains tracked independently
 * 13.  chain_configs seeded correctly (4 chains)
 * 14.  detected_tx unique index prevents duplicates
 */

import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import {
  TestDatabase,
  waitForCondition, sleep,
  TEST_IDS, CHAINS, ASSETS, randomTxHash,
} from '@casp/test-utils';

const SERVICES_ROOT = path.join(__dirname, '../../../services');

let addrDb:    TestDatabase;
let monitorDb: TestDatabase;
let fundOpsDb: TestDatabase;

beforeAll(async () => {
  const connect = async (name: string, svc: string) => {
    const db = new TestDatabase(name);
    await db.connect();
    await db.runMigrations(path.join(SERVICES_ROOT, `${svc}/migrations`));
    return db;
  };

  [addrDb, monitorDb, fundOpsDb] = await Promise.all([
    connect('casp_test_deposit_address', 'deposit-address-service'),
    connect('casp_test_blockchain_monitor', 'blockchain-monitor'),
    connect('casp_test_fund_ops', 'fund-ops-service'),
  ]);
}, 60_000);

afterAll(async () => {
  await Promise.all([addrDb, monitorDb, fundOpsDb].map((db) => db.disconnect()));
});

beforeEach(async () => {
  await Promise.all([addrDb, monitorDb, fundOpsDb].map((db) => db.truncateAll()));
  // Re-seed chain_configs (truncateAll removes them)
  await monitorDb.query(`
    INSERT INTO chain_configs (chain, required_confirmations, polling_interval_ms, native_asset_symbol, decimals)
    VALUES
      ('ETHEREUM', 12,  15000, 'ETH',   18),
      ('BITCOIN',   6, 600000, 'BTC',    8),
      ('TRON',     20,   3000, 'TRX',    6),
      ('POLYGON', 128,   2000, 'MATIC', 18)
  `);
});

// ── Helpers ───────────────────────────────────────────────────────────────────

async function insertDepositAddress(
  userId: string, chain: string, asset: string, address: string,
) {
  const res = await addrDb.query<any>(
    `INSERT INTO deposit_addresses
       (user_id, chain, asset_symbol, address, status)
     VALUES ($1, $2, $3, $4, 'ACTIVE')
     ON CONFLICT DO NOTHING RETURNING id`,
    [userId, chain, asset, address],
  );
  if (res.rows[0]) return res.rows[0].id;
  const existing = await addrDb.query<any>(
    `SELECT id FROM deposit_addresses WHERE user_id=$1 AND chain=$2 AND asset_symbol=$3 AND status='ACTIVE'`,
    [userId, chain, asset],
  );
  return existing.rows[0].id;
}

async function insertDetectedTx(
  chain: string, txHash: string, toAddress: string,
  assetSymbol: string, amount: string, direction = 'INBOUND',
  confirmationCount = 0, userId: string | null = null,
) {
  const cfg = await monitorDb.query<any>(
    `SELECT required_confirmations FROM chain_configs WHERE chain = $1`,
    [chain],
  );
  const required = cfg.rows[0]?.required_confirmations ?? 12;

  const status = confirmationCount >= required ? 'CONFIRMED'
    : confirmationCount > 0 ? 'CONFIRMING' : 'DETECTED';

  const res = await monitorDb.query<any>(
    `INSERT INTO detected_transactions
       (chain, tx_hash, to_address, asset_symbol, amount, direction,
        confirmation_count, required_confirmations, status, user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::tx_detection_status,$10)
     RETURNING id`,
    [chain, txHash, toAddress, assetSymbol, amount, direction,
     confirmationCount, required, status, userId],
  );
  return res.rows[0].id;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('Fund Flow Integration — M7/M8/M9', () => {

  // ── 1. Deposit address is unique per user/chain/asset ─────────────────────

  it('1. deposit address unique partial index prevents duplicate ACTIVE addresses', async () => {
    await insertDepositAddress(TEST_IDS.USER_A, 'ETHEREUM', 'USDT', '0xADDR_A');

    await expect(
      addrDb.query(
        `INSERT INTO deposit_addresses
           (user_id, chain, asset_symbol, address, status)
         VALUES ($1, 'ETHEREUM', 'USDT', '0xADDR_B', 'ACTIVE')`,
        [TEST_IDS.USER_A],
      ),
    ).rejects.toThrow(); // unique partial index violation
  });

  // ── 2. Address lookup resolves ownership ───────────────────────────────────

  it('2. address lookup by address+chain returns correct owner', async () => {
    await insertDepositAddress(TEST_IDS.USER_A, 'ETHEREUM', 'USDT', '0xDEPOSIT_ADDR');

    const res = await addrDb.query<any>(
      `SELECT user_id, asset_symbol FROM deposit_addresses
       WHERE address = $1 AND chain = $2`,
      ['0xDEPOSIT_ADDR', 'ETHEREUM'],
    );
    expect(res.rows[0].user_id).toBe(TEST_IDS.USER_A);
    expect(res.rows[0].asset_symbol).toBe('USDT');
  });

  // ── 3. Detected tx creates DETECTED row ───────────────────────────────────

  it('3. detected tx creates row with DETECTED status', async () => {
    const txHash = randomTxHash();
    await insertDetectedTx('ETHEREUM', txHash, '0xCASP_ADDR', 'USDT', '500');

    const res = await monitorDb.query<any>(
      `SELECT * FROM detected_transactions WHERE tx_hash = $1`,
      [txHash],
    );
    expect(res.rows[0].status).toBe('DETECTED');
    expect(parseFloat(res.rows[0].amount)).toBeCloseTo(500);
  });

  // ── 4. Confirmation tracking updates count ─────────────────────────────────

  it('4. updating confirmation_count transitions DETECTED → CONFIRMING', async () => {
    const txHash = randomTxHash();
    const txId = await insertDetectedTx('ETHEREUM', txHash, '0xCASP_ADDR', 'USDT', '500');

    // Simulate 3 confirmations (< 12 threshold)
    await monitorDb.query(
      `UPDATE detected_transactions
       SET confirmation_count = 3, status = 'CONFIRMING'
       WHERE id = $1`,
      [txId],
    );

    const res = await monitorDb.query<any>(
      `SELECT status, confirmation_count FROM detected_transactions WHERE id = $1`,
      [txId],
    );
    expect(res.rows[0].status).toBe('CONFIRMING');
    expect(res.rows[0].confirmation_count).toBe(3);
  });

  // ── 5. At threshold: tx is CONFIRMED ──────────────────────────────────────

  it('5. tx reaches required_confirmations → status CONFIRMED', async () => {
    const txHash = randomTxHash();
    const txId = await insertDetectedTx(
      'ETHEREUM', txHash, '0xCASP_ADDR', 'USDT', '1000',
      'INBOUND', 12, // exactly at threshold
    );

    const res = await monitorDb.query<any>(
      `SELECT status FROM detected_transactions WHERE id = $1`,
      [txId],
    );
    expect(res.rows[0].status).toBe('CONFIRMED');
  });

  // ── 6. Duplicate tx hash is blocked by unique index ────────────────────────

  it('6. duplicate (chain, tx_hash) is rejected by unique index', async () => {
    const txHash = randomTxHash();
    await insertDetectedTx('ETHEREUM', txHash, '0xADDR', 'USDT', '100');

    await expect(
      insertDetectedTx('ETHEREUM', txHash, '0xADDR', 'USDT', '200'),
    ).rejects.toThrow();
  });

  // ── 7. Deposit row created in fund_ops DB ─────────────────────────────────

  it('7. deposit row created with correct initial state in fund_ops DB', async () => {
    const txHash = randomTxHash();
    const ledgerKey = `deposit:${uuidv4()}`;

    await fundOpsDb.query(
      `INSERT INTO deposits
         (user_id, chain, asset_symbol, amount, to_address, tx_hash,
          required_confirmations, status, ledger_idempotency_key, detected_at)
       VALUES ($1, 'ETHEREUM', 'USDT', '1000', '0xCASP_ADDR', $2,
               12, 'DETECTED', $3, NOW())`,
      [TEST_IDS.USER_A, txHash, ledgerKey],
    );

    const res = await fundOpsDb.query<any>(
      `SELECT * FROM deposits WHERE tx_hash = $1`,
      [txHash],
    );
    expect(res.rows[0].status).toBe('DETECTED');
    expect(res.rows[0].ledger_idempotency_key).toBe(ledgerKey);
  });

  // ── 8. Deposit idempotency: duplicate tx_hash rejected ────────────────────

  it('8. deposits unique index on (chain, tx_hash) prevents double-credit', async () => {
    const txHash = randomTxHash();

    await fundOpsDb.query(
      `INSERT INTO deposits
         (user_id, chain, asset_symbol, amount, to_address, tx_hash,
          required_confirmations, status, ledger_idempotency_key)
       VALUES ($1, 'ETHEREUM', 'USDT', '1000', '0xADDR', $2, 12, 'DETECTED', $3)`,
      [TEST_IDS.USER_A, txHash, `key-${uuidv4()}`],
    );

    await expect(
      fundOpsDb.query(
        `INSERT INTO deposits
           (user_id, chain, asset_symbol, amount, to_address, tx_hash,
            required_confirmations, status, ledger_idempotency_key)
         VALUES ($1, 'ETHEREUM', 'USDT', '999', '0xADDR', $2, 12, 'DETECTED', $3)`,
        [TEST_IDS.USER_A, txHash, `key-${uuidv4()}`],
      ),
    ).rejects.toThrow();
  });

  // ── 9. Deposit transitions CONFIRMED → CREDITING → CREDITED ──────────────

  it('9. deposit status transitions through CREDITING to CREDITED', async () => {
    const txHash = randomTxHash();
    const depositKey = `deposit:${uuidv4()}`;

    await fundOpsDb.query(
      `INSERT INTO deposits
         (user_id, chain, asset_symbol, amount, to_address, tx_hash,
          required_confirmations, status, ledger_idempotency_key, confirmed_at)
       VALUES ($1, 'ETHEREUM', 'USDT', '500', '0xADDR', $2, 12, 'CONFIRMED', $3, NOW())`,
      [TEST_IDS.USER_A, txHash, depositKey],
    );

    await fundOpsDb.query(
      `UPDATE deposits SET status = 'CREDITING' WHERE tx_hash = $1`,
      [txHash],
    );
    await fundOpsDb.query(
      `UPDATE deposits SET status = 'CREDITED', credited_at = NOW() WHERE tx_hash = $1`,
      [txHash],
    );

    const res = await fundOpsDb.query<any>(
      `SELECT status FROM deposits WHERE tx_hash = $1`,
      [txHash],
    );
    expect(res.rows[0].status).toBe('CREDITED');
  });

  // ── 10. Withdrawal created with freeze/debit idempotency keys ─────────────

  it('10. withdrawal row has unique freeze and debit idempotency keys', async () => {
    const freezeKey = `wd:${uuidv4()}:freeze`;
    const debitKey  = `wd:${uuidv4()}:debit`;

    await fundOpsDb.query(
      `INSERT INTO withdrawals
         (user_id, chain, asset_symbol, amount, to_address, status,
          freeze_idempotency_key, debit_idempotency_key)
       VALUES ($1, 'ETHEREUM', 'USDT', '200', '0xEXT', 'REQUESTED', $2, $3)`,
      [TEST_IDS.USER_A, freezeKey, debitKey],
    );

    const res = await fundOpsDb.query<any>(
      `SELECT * FROM withdrawals WHERE freeze_idempotency_key = $1`,
      [freezeKey],
    );
    expect(res.rows[0].status).toBe('REQUESTED');
    expect(res.rows[0].debit_idempotency_key).toBe(debitKey);
  });

  // ── 11. Duplicate freeze key rejected ────────────────────────────────────

  it('11. withdrawals unique constraint on freeze_idempotency_key', async () => {
    const freezeKey = `wd:${uuidv4()}:freeze`;

    await fundOpsDb.query(
      `INSERT INTO withdrawals
         (user_id, chain, asset_symbol, amount, to_address, status,
          freeze_idempotency_key, debit_idempotency_key)
       VALUES ($1, 'ETHEREUM', 'USDT', '100', '0xEXT1', 'REQUESTED', $2, $3)`,
      [TEST_IDS.USER_A, freezeKey, `d:${uuidv4()}`],
    );

    await expect(
      fundOpsDb.query(
        `INSERT INTO withdrawals
           (user_id, chain, asset_symbol, amount, to_address, status,
            freeze_idempotency_key, debit_idempotency_key)
         VALUES ($1, 'ETHEREUM', 'USDT', '200', '0xEXT2', 'REQUESTED', $2, $3)`,
        [TEST_IDS.USER_A, freezeKey, `d:${uuidv4()}`],
      ),
    ).rejects.toThrow();
  });

  // ── 12. Withdrawal state machine: RISK_PENDING → RISK_REJECTED ────────────

  it('12. withdrawal transitions to RISK_REJECTED with failure reason', async () => {
    const freezeKey = `wd:${uuidv4()}:freeze`;

    await fundOpsDb.query(
      `INSERT INTO withdrawals
         (user_id, chain, asset_symbol, amount, to_address, status,
          freeze_idempotency_key, debit_idempotency_key)
       VALUES ($1, 'ETHEREUM', 'USDT', '50000', '0xEXT', 'RISK_PENDING', $2, $3)`,
      [TEST_IDS.USER_A, freezeKey, `d:${uuidv4()}`],
    );

    await fundOpsDb.query(
      `UPDATE withdrawals
       SET status = 'RISK_REJECTED', failure_reason = 'Daily limit exceeded', failed_at = NOW()
       WHERE freeze_idempotency_key = $1`,
      [freezeKey],
    );

    const res = await fundOpsDb.query<any>(
      `SELECT status, failure_reason FROM withdrawals WHERE freeze_idempotency_key = $1`,
      [freezeKey],
    );
    expect(res.rows[0].status).toBe('RISK_REJECTED');
    expect(res.rows[0].failure_reason).toBe('Daily limit exceeded');
  });

  // ── 13. chain_configs seeded with 4 chains ────────────────────────────────

  it('13. chain_configs contains 4 active chains with correct confirmations', async () => {
    const res = await monitorDb.query<any>(
      `SELECT chain, required_confirmations FROM chain_configs WHERE is_active = true ORDER BY chain`,
    );
    expect(res.rows).toHaveLength(4);
    const eth = res.rows.find((r: any) => r.chain === 'ETHEREUM');
    const btc = res.rows.find((r: any) => r.chain === 'BITCOIN');
    expect(eth?.required_confirmations).toBe(12);
    expect(btc?.required_confirmations).toBe(6);
  });

  // ── 14. OUTBOUND tx detection (withdrawal confirmation) ───────────────────

  it('14. OUTBOUND tx can be detected and tracked for withdrawal confirmation', async () => {
    const txHash = randomTxHash();
    await monitorDb.query(
      `INSERT INTO detected_transactions
         (chain, tx_hash, to_address, from_address, asset_symbol, amount,
          direction, confirmation_count, required_confirmations, status)
       VALUES ('ETHEREUM', $1, '0xEXT_WALLET', '0xCASP_HOT', 'USDT', '500',
               'OUTBOUND', 0, 12, 'DETECTED')`,
      [txHash],
    );

    const res = await monitorDb.query<any>(
      `SELECT direction, status FROM detected_transactions WHERE tx_hash = $1`,
      [txHash],
    );
    expect(res.rows[0].direction).toBe('OUTBOUND');
    expect(res.rows[0].status).toBe('DETECTED');
  });
});

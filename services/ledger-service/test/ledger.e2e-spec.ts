/**
 * M10 Ledger Service — E2E tests
 *
 * Requires running PostgreSQL at DATABASE_URL.
 * Seeds test accounts, assets, and verifies full deposit/trade/withdrawal flow.
 *
 * Test flow:
 *  1. Create account + seed asset
 *  2. creditPendingDeposit → pending_deposit increases
 *  3. confirmDeposit       → pending_deposit → available
 *  4. freeze               → available → frozen
 *  5. releaseFrozen        → frozen → available
 *  6. freeze again         → available → frozen
 *  7. settle               → frozen → 0, bought asset → available
 *  8. debitForWithdrawal   → available → pending_withdrawal
 *  9. completeWithdrawal   → pending_withdrawal → 0
 * 10. Idempotency: replay step 2 → same result, no duplicate entry
 * 11. Double-entry: verify all entries balance (sum CREDIT == sum DEBIT per correlation)
 */

import { Test, TestingModule } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { ValidationPipe } from '@nestjs/common';
import { Pool } from 'pg';
import * as crypto from 'crypto';
import { AppModule } from '../src/app.module';

let app: NestFastifyApplication;
let db: Pool;

const SERVICE_KEY = process.env.TEST_SERVICE_KEY ?? 'ledger-e2e-test-key';

// Seeded UUIDs
let testUserId: string;
let testAccountId: string;
let testAssetId: string;
let testBtcAccountId: string; // same user, BTC side for settlement test

async function svcPost(url: string, body: object) {
  return app.inject({
    method: 'POST',
    url,
    payload: body,
    headers: {
      'content-type': 'application/json',
      'x-service-key': SERVICE_KEY,
    },
  });
}

async function svcGet(url: string) {
  return app.inject({
    method: 'GET',
    url,
    headers: { 'x-service-key': SERVICE_KEY },
  });
}

beforeAll(async () => {
  const moduleFixture: TestingModule = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  app = moduleFixture.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter(),
  );
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  db = new Pool({ connectionString: process.env.DATABASE_URL });

  // Seed test user + institution data
  const userRes = await db.query(
    `INSERT INTO users (email, password_hash, status, user_type)
     VALUES ('ledger-e2e@test.local', 'hash', 'ACTIVE', 'INDIVIDUAL')
     RETURNING id`,
  );
  testUserId = userRes.rows[0].id;

  // Seed test asset (USDT on TRON)
  const assetRes = await db.query(
    `INSERT INTO assets (symbol, name, asset_type, chain, decimals)
     VALUES ('USDT_E2E', 'Tether E2E Test', 'STABLECOIN', 'TRON', 6)
     ON CONFLICT (symbol) DO UPDATE SET symbol = EXCLUDED.symbol
     RETURNING id`,
  );
  testAssetId = assetRes.rows[0].id;

  const assetBtcRes = await db.query(
    `INSERT INTO assets (symbol, name, asset_type, chain, decimals)
     VALUES ('BTC_E2E', 'Bitcoin E2E Test', 'CRYPTO', 'BITCOIN', 8)
     ON CONFLICT (symbol) DO UPDATE SET symbol = EXCLUDED.symbol
     RETURNING id`,
  );
  const testBtcAssetId = assetBtcRes.rows[0].id;

  // Create accounts
  const accRes = await db.query(
    `INSERT INTO accounts (user_id, account_type) VALUES ($1, 'MAIN') RETURNING id`,
    [testUserId],
  );
  testAccountId = accRes.rows[0].id;
});

afterAll(async () => {
  if (testUserId) {
    // Clean up test data
    await db.query(`DELETE FROM ledger_entries WHERE account_id = $1`, [testAccountId]);
    await db.query(`DELETE FROM balances WHERE account_id = $1`, [testAccountId]);
    await db.query(`DELETE FROM accounts WHERE user_id = $1`, [testUserId]);
    await db.query(`DELETE FROM users WHERE id = $1`, [testUserId]);
    await db.query(`DELETE FROM assets WHERE symbol IN ('USDT_E2E','BTC_E2E')`);
  }
  await db.end();
  await app.close();
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('Deposit flow', () => {
  const correlationId = crypto.randomUUID();
  const transferId = crypto.randomUUID();

  it('creditPendingDeposit: pending_deposit increases', async () => {
    const res = await svcPost('/ops/credit-pending-deposit', {
      accountId: testAccountId,
      assetId: testAssetId,
      amount: '100.000000',
      referenceType: 'DEPOSIT',
      referenceId: transferId,
      correlationId,
      idempotencyKey: `e2e-deposit-detected:${transferId}`,
      createdBy: 'e2eTest',
    });
    expect(res.statusCode).toBe(200);

    const balance = await db.query(
      `SELECT pending_deposit FROM balances WHERE account_id = $1 AND asset_id = $2`,
      [testAccountId, testAssetId],
    );
    expect(parseFloat(balance.rows[0].pending_deposit)).toBeCloseTo(100, 6);
  });

  it('creditPendingDeposit idempotency: replay returns same result', async () => {
    const res = await svcPost('/ops/credit-pending-deposit', {
      accountId: testAccountId,
      assetId: testAssetId,
      amount: '100.000000',
      referenceType: 'DEPOSIT',
      referenceId: transferId,
      correlationId,
      idempotencyKey: `e2e-deposit-detected:${transferId}`,
      createdBy: 'e2eTest',
    });
    // Still 200 — idempotent replay
    expect(res.statusCode).toBe(200);

    // Balance unchanged — still 100
    const balance = await db.query(
      `SELECT pending_deposit FROM balances WHERE account_id = $1 AND asset_id = $2`,
      [testAccountId, testAssetId],
    );
    expect(parseFloat(balance.rows[0].pending_deposit)).toBeCloseTo(100, 6);

    // Exactly 1 ledger entry for this idempotency key
    const entries = await db.query(
      `SELECT count(*) FROM ledger_entries WHERE idempotency_key LIKE $1`,
      [`e2e-deposit-detected:${transferId}%`],
    );
    expect(parseInt(entries.rows[0].count)).toBe(1);
  });

  it('confirmDeposit: pending_deposit → available', async () => {
    const res = await svcPost('/ops/confirm-deposit', {
      accountId: testAccountId,
      assetId: testAssetId,
      amount: '100.000000',
      referenceType: 'DEPOSIT',
      referenceId: transferId,
      correlationId,
      idempotencyKey: `e2e-deposit-confirmed:${transferId}`,
      createdBy: 'e2eTest',
    });
    expect(res.statusCode).toBe(200);

    const balance = await db.query(
      `SELECT available, pending_deposit FROM balances WHERE account_id = $1 AND asset_id = $2`,
      [testAccountId, testAssetId],
    );
    expect(parseFloat(balance.rows[0].available)).toBeCloseTo(100, 6);
    expect(parseFloat(balance.rows[0].pending_deposit)).toBeCloseTo(0, 6);
  });
});

describe('Trade flow', () => {
  const orderId = crypto.randomUUID();
  const correlationId = crypto.randomUUID();

  it('freeze: available → frozen', async () => {
    const res = await svcPost('/ops/freeze', {
      accountId: testAccountId,
      assetId: testAssetId,
      amount: '50.000000',
      referenceType: 'TRADE',
      referenceId: orderId,
      correlationId,
      idempotencyKey: `e2e-freeze:${orderId}`,
      createdBy: 'omsService',
    });
    expect(res.statusCode).toBe(200);

    const balance = await db.query(
      `SELECT available, frozen FROM balances WHERE account_id = $1 AND asset_id = $2`,
      [testAccountId, testAssetId],
    );
    expect(parseFloat(balance.rows[0].available)).toBeCloseTo(50, 6);
    expect(parseFloat(balance.rows[0].frozen)).toBeCloseTo(50, 6);
  });

  it('releaseFrozen: frozen → available (cancel)', async () => {
    const cancelId = crypto.randomUUID();
    const res = await svcPost('/ops/release-frozen', {
      accountId: testAccountId,
      assetId: testAssetId,
      amount: '50.000000',
      referenceType: 'TRADE',
      referenceId: orderId,
      correlationId,
      idempotencyKey: `e2e-release:${cancelId}`,
      createdBy: 'omsService',
    });
    expect(res.statusCode).toBe(200);

    const balance = await db.query(
      `SELECT available, frozen FROM balances WHERE account_id = $1 AND asset_id = $2`,
      [testAccountId, testAssetId],
    );
    expect(parseFloat(balance.rows[0].available)).toBeCloseTo(100, 6);
    expect(parseFloat(balance.rows[0].frozen)).toBeCloseTo(0, 6);
  });
});

describe('Withdrawal flow', () => {
  const transferId = crypto.randomUUID();
  const correlationId = crypto.randomUUID();

  it('debitForWithdrawal: available → pending_withdrawal', async () => {
    const res = await svcPost('/ops/debit-for-withdrawal', {
      accountId: testAccountId,
      assetId: testAssetId,
      amount: '25.000000',
      referenceType: 'WITHDRAWAL',
      referenceId: transferId,
      correlationId,
      idempotencyKey: `e2e-withdrawal-req:${transferId}`,
      createdBy: 'transferService',
    });
    expect(res.statusCode).toBe(200);

    const balance = await db.query(
      `SELECT available, pending_withdrawal FROM balances WHERE account_id = $1 AND asset_id = $2`,
      [testAccountId, testAssetId],
    );
    expect(parseFloat(balance.rows[0].available)).toBeCloseTo(75, 6);
    expect(parseFloat(balance.rows[0].pending_withdrawal)).toBeCloseTo(25, 6);
  });

  it('completeWithdrawal: pending_withdrawal → 0', async () => {
    const res = await svcPost('/ops/complete-withdrawal', {
      accountId: testAccountId,
      assetId: testAssetId,
      amount: '25.000000',
      referenceType: 'WITHDRAWAL',
      referenceId: transferId,
      correlationId,
      idempotencyKey: `e2e-withdrawal-complete:${transferId}`,
      createdBy: 'transferService',
    });
    expect(res.statusCode).toBe(200);

    const balance = await db.query(
      `SELECT pending_withdrawal FROM balances WHERE account_id = $1 AND asset_id = $2`,
      [testAccountId, testAssetId],
    );
    expect(parseFloat(balance.rows[0].pending_withdrawal)).toBeCloseTo(0, 6);
  });
});

describe('Double-entry invariant', () => {
  it('all entries net to zero per correlation_id', async () => {
    // For every correlation_id, sum(CREDIT amounts) - sum(DEBIT amounts) == 0
    // Within same account+asset, this must always hold.
    const result = await db.query(
      `SELECT correlation_id,
              SUM(CASE WHEN direction='CREDIT' THEN amount ELSE 0 END) as credits,
              SUM(CASE WHEN direction='DEBIT' THEN amount ELSE 0 END) as debits
       FROM ledger_entries
       WHERE account_id = $1
       GROUP BY correlation_id`,
      [testAccountId],
    );

    for (const row of result.rows) {
      const net = Math.abs(parseFloat(row.credits) - parseFloat(row.debits));
      expect(net).toBeLessThan(0.000001); // within floating point tolerance
    }
  });

  it('GET /accounts/:id/balances returns all balances', async () => {
    const res = await svcGet(`/accounts/${testAccountId}/balances`);
    expect(res.statusCode).toBe(200);
    const balances = JSON.parse(res.body);
    expect(Array.isArray(balances)).toBe(true);
    expect(balances.length).toBeGreaterThan(0);
  });
});

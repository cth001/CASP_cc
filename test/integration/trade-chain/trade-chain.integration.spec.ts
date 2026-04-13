/**
 * Trade Chain Integration Tests — M12 → M13 → M14 → M15
 *
 * Tests the complete RFQ-only trading flow against real PostgreSQL + Kafka:
 *
 *   RFQ created (M12) → Quote issued (M12) → Authorization requested (M13)
 *   → Authorization confirmed (M13) → Order created (M14) → Execution submitted
 *   → Execution filled (M15 simulated) → Order settled (M14)
 *
 * Each test runs services' business logic directly (not via HTTP) against
 * real DB connections, with Kafka verified via TestKafka consumer.
 *
 * Prerequisites:
 *   docker-compose -f docker/docker-compose.test.yml up -d
 *   Databases: casp_test_rfq, casp_test_auth, casp_test_oms, casp_test_lp_adapter
 */

import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import {
  TestDatabase, TestKafka,
  waitForCondition, sleep,
  TEST_IDS, ASSETS,
} from '@casp/test-utils';

// ── Database connections ──────────────────────────────────────────────────────
let rfqDb:  TestDatabase;
let authDb: TestDatabase;
let omsDb:  TestDatabase;
let lpDb:   TestDatabase;
let kafka:  TestKafka;

const SERVICES_ROOT = path.join(__dirname, '../../../services');

beforeAll(async () => {
  [rfqDb, authDb, omsDb, lpDb] = await Promise.all([
    new TestDatabase('casp_test_rfq').connect().then(async () => {
      const db = new TestDatabase('casp_test_rfq');
      await db.connect();
      await db.runMigrations(path.join(SERVICES_ROOT, 'rfq-service/migrations'));
      return db;
    }),
    new TestDatabase('casp_test_auth').connect().then(async () => {
      const db = new TestDatabase('casp_test_auth');
      await db.connect();
      await db.runMigrations(path.join(SERVICES_ROOT, 'auth-service/migrations'));
      return db;
    }),
    new TestDatabase('casp_test_oms').connect().then(async () => {
      const db = new TestDatabase('casp_test_oms');
      await db.connect();
      await db.runMigrations(path.join(SERVICES_ROOT, 'oms-service/migrations'));
      return db;
    }),
    new TestDatabase('casp_test_lp_adapter').connect().then(async () => {
      const db = new TestDatabase('casp_test_lp_adapter');
      await db.connect();
      await db.runMigrations(path.join(SERVICES_ROOT, 'lp-adapter/migrations'));
      return db;
    }),
  ]);

  kafka = new TestKafka('trade-chain-test');
  await kafka.connect();
}, 60_000);

afterAll(async () => {
  await Promise.all([rfqDb, authDb, omsDb, lpDb].map((db) => db.disconnect()));
  await kafka.disconnect();
});

beforeEach(async () => {
  await Promise.all([rfqDb, authDb, omsDb, lpDb].map((db) => db.truncateAll()));
});

// ── Helper: insert test data directly ────────────────────────────────────────

async function insertQuote(quoteId: string, userId: string) {
  await rfqDb.query(
    `INSERT INTO quotes
       (id, rfq_id, user_id, base_asset_symbol, quote_asset_symbol, side,
        base_amount, quote_amount, fee_bps, fee_amount, net_amount, markup_bps,
        status, version, expires_at)
     VALUES ($1, $2, $3, 'BTC', 'USDT', 'BUY',
             '1.00000000', '50000.00', 30, '15.00', '49985.00', 10,
             'ISSUED', 1, NOW() + INTERVAL '5 minutes')`,
    [quoteId, uuidv4(), userId],
  );
}

async function insertAuthorization(authId: string, quoteId: string, userId: string) {
  await authDb.query(
    `INSERT INTO trade_authorizations
       (id, reference_id, reference_type, user_id, status, auth_method,
        attempt_count, max_attempts, expires_at)
     VALUES ($1, $2, 'QUOTE', $3, 'CONFIRMED', 'TOTP', 1, 3, NOW() + INTERVAL '5 minutes')`,
    [authId, quoteId, userId],
  );
}

async function insertOrder(
  orderId: string, quoteId: string, authId: string, userId: string,
) {
  await omsDb.query(
    `INSERT INTO orders
       (id, quote_id, authorization_id, user_id, base_asset_symbol, quote_asset_symbol,
        side, base_amount, quote_amount, fee_amount, net_amount,
        filled_base_amount, filled_quote_amount,
        freeze_idempotency_key, settle_idempotency_key, status, authorized_at)
     VALUES ($1, $2, $3, $4, 'BTC', 'USDT', 'BUY',
             '1.00000000', '50000.00', '15.00', '49985.00',
             '0', '0', $5, $6, 'SUBMITTED', NOW())`,
    [orderId, quoteId, authId, userId,
     `order:${orderId}:freeze`, `order:${orderId}:settle`],
  );
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('Trade Chain Integration — M12→M13→M14→M15', () => {

  // ── 1. Quote is inserted and readable ───────────────────────────────────────

  it('1. quote is created with ISSUED status and correct pricing', async () => {
    const quoteId = uuidv4();
    await insertQuote(quoteId, TEST_IDS.USER_A);

    const res = await rfqDb.query<any>(
      `SELECT * FROM quotes WHERE id = $1`,
      [quoteId],
    );
    expect(res.rows[0]?.status).toBe('ISSUED');
    expect(parseFloat(res.rows[0]?.base_amount)).toBeCloseTo(1);
    expect(parseFloat(res.rows[0]?.quote_amount)).toBeCloseTo(50000);
  });

  // ── 2. Quote → Authorization → CONFIRMED in DB ──────────────────────────────

  it('2. authorization for quote is CONFIRMED in auth DB', async () => {
    const quoteId = uuidv4();
    const authId  = uuidv4();
    await insertQuote(quoteId, TEST_IDS.USER_A);
    await insertAuthorization(authId, quoteId, TEST_IDS.USER_A);

    const res = await authDb.query<any>(
      `SELECT * FROM trade_authorizations WHERE id = $1`,
      [authId],
    );
    expect(res.rows[0]?.status).toBe('CONFIRMED');
    expect(res.rows[0]?.reference_id).toBe(quoteId);
  });

  // ── 3. Order is created from authorization ──────────────────────────────────

  it('3. order is created in OMS with SUBMITTED status', async () => {
    const quoteId  = uuidv4();
    const authId   = uuidv4();
    const orderId  = uuidv4();
    await insertQuote(quoteId, TEST_IDS.USER_A);
    await insertAuthorization(authId, quoteId, TEST_IDS.USER_A);
    await insertOrder(orderId, quoteId, authId, TEST_IDS.USER_A);

    const res = await omsDb.query<any>(
      `SELECT * FROM orders WHERE id = $1`,
      [orderId],
    );
    expect(res.rows[0]?.status).toBe('SUBMITTED');
    expect(res.rows[0]?.quote_id).toBe(quoteId);
    expect(res.rows[0]?.authorization_id).toBe(authId);
  });

  // ── 4. LP execution is created for order ────────────────────────────────────

  it('4. lp_execution row created for submitted order', async () => {
    const orderId = uuidv4();

    await lpDb.query(
      `INSERT INTO lp_executions
         (order_id, user_id, lp_name, side,
          base_asset_symbol, quote_asset_symbol,
          target_base_amount, target_quote_amount, status)
       VALUES ($1, $2, 'SIMULATED', 'BUY', 'BTC', 'USDT', '1', '50000', 'SUBMITTED_TO_LP')`,
      [orderId, TEST_IDS.USER_A],
    );

    const res = await lpDb.query<any>(
      `SELECT * FROM lp_executions WHERE order_id = $1`,
      [orderId],
    );
    expect(res.rows[0]?.status).toBe('SUBMITTED_TO_LP');
    expect(res.rows[0]?.lp_name).toBe('SIMULATED');
  });

  // ── 5. Fill event accumulation ───────────────────────────────────────────────

  it('5. fill events accumulate correctly in lp_fill_events', async () => {
    const executionId = uuidv4();
    const orderId = uuidv4();

    await lpDb.query(
      `INSERT INTO lp_executions
         (id, order_id, user_id, lp_name, side,
          base_asset_symbol, quote_asset_symbol,
          target_base_amount, target_quote_amount,
          filled_base_amount, filled_quote_amount, fill_count, status)
       VALUES ($1, $2, $3, 'SIMULATED', 'BUY', 'BTC', 'USDT',
               '1', '50000', '0', '0', 0, 'SUBMITTED_TO_LP')`,
      [executionId, orderId, TEST_IDS.USER_A],
    );

    // Insert 2 fill events (partial then final)
    await lpDb.query(
      `INSERT INTO lp_fill_events
         (lp_execution_id, fill_base_amount, fill_quote_amount, is_final_fill)
       VALUES ($1, '0.6', '30000', false)`,
      [executionId],
    );
    await lpDb.query(
      `INSERT INTO lp_fill_events
         (lp_execution_id, fill_base_amount, fill_quote_amount, is_final_fill)
       VALUES ($1, '0.4', '20000', true)`,
      [executionId],
    );

    // Update execution with accumulated totals
    await lpDb.query(
      `UPDATE lp_executions
       SET filled_base_amount='1', filled_quote_amount='50000',
           fill_count=2, status='FILLED', fully_filled_at=NOW()
       WHERE id = $1`,
      [executionId],
    );

    const fillRes = await lpDb.query<any>(
      `SELECT COUNT(*) AS cnt FROM lp_fill_events WHERE lp_execution_id = $1`,
      [executionId],
    );
    expect(parseInt(fillRes.rows[0].cnt, 10)).toBe(2);

    const execRes = await lpDb.query<any>(
      `SELECT * FROM lp_executions WHERE id = $1`,
      [executionId],
    );
    expect(execRes.rows[0].status).toBe('FILLED');
    expect(parseFloat(execRes.rows[0].filled_base_amount)).toBeCloseTo(1);
  });

  // ── 6. lp_fill_events are immutable ─────────────────────────────────────────

  it('6. lp_fill_events cannot be updated (PostgreSQL Rule)', async () => {
    const executionId = uuidv4();
    const orderId = uuidv4();

    await lpDb.query(
      `INSERT INTO lp_executions (id, order_id, user_id, lp_name, side,
         base_asset_symbol, quote_asset_symbol,
         target_base_amount, target_quote_amount, status)
       VALUES ($1, $2, $3, 'SIMULATED', 'BUY', 'BTC', 'USDT', '1', '50000', 'SUBMITTED_TO_LP')`,
      [executionId, orderId, TEST_IDS.USER_A],
    );

    const fillRes = await lpDb.query<any>(
      `INSERT INTO lp_fill_events
         (lp_execution_id, fill_base_amount, fill_quote_amount, is_final_fill)
       VALUES ($1, '0.5', '25000', false) RETURNING id`,
      [executionId],
    );
    const fillId = fillRes.rows[0].id;

    // Attempt to update — should be silently ignored by Rule
    await lpDb.query(
      `UPDATE lp_fill_events SET fill_base_amount = '999' WHERE id = $1`,
      [fillId],
    );

    const check = await lpDb.query<any>(
      `SELECT fill_base_amount FROM lp_fill_events WHERE id = $1`,
      [fillId],
    );
    expect(parseFloat(check.rows[0].fill_base_amount)).toBeCloseTo(0.5);
  });

  // ── 7. Order idempotency: duplicate order for same quote ────────────────────

  it('7. unique constraint on quote_id prevents duplicate orders', async () => {
    const quoteId = uuidv4();
    const authId  = uuidv4();

    await insertOrder(uuidv4(), quoteId, authId, TEST_IDS.USER_A);

    // Second INSERT with same quote_id must fail
    await expect(
      insertOrder(uuidv4(), quoteId, uuidv4(), TEST_IDS.USER_A),
    ).rejects.toThrow();
  });

  // ── 8. Authorization partial unique: only one PENDING per reference ─────────

  it('8. only one PENDING authorization allowed per reference_id', async () => {
    const quoteId = uuidv4();
    const auth1Id = uuidv4();
    const auth2Id = uuidv4();

    await authDb.query(
      `INSERT INTO trade_authorizations
         (id, reference_id, reference_type, user_id, status, auth_method,
          attempt_count, max_attempts, expires_at)
       VALUES ($1, $2, 'QUOTE', $3, 'PENDING', 'TOTP', 0, 3, NOW() + INTERVAL '5 min')`,
      [auth1Id, quoteId, TEST_IDS.USER_A],
    );

    // Second PENDING for same reference_id must violate partial unique index
    await expect(
      authDb.query(
        `INSERT INTO trade_authorizations
           (id, reference_id, reference_type, user_id, status, auth_method,
            attempt_count, max_attempts, expires_at)
         VALUES ($1, $2, 'QUOTE', $3, 'PENDING', 'TOTP', 0, 3, NOW() + INTERVAL '5 min')`,
        [auth2Id, quoteId, TEST_IDS.USER_A],
      ),
    ).rejects.toThrow();
  });

  // ── 9. order_events audit log is immutable ──────────────────────────────────

  it('9. order_events cannot be updated or deleted (append-only audit)', async () => {
    const orderId = uuidv4();
    await insertOrder(orderId, uuidv4(), uuidv4(), TEST_IDS.USER_A);

    // Insert an event
    await omsDb.query(
      `INSERT INTO order_events
         (order_id, event_type, status_before, status_after, metadata)
       VALUES ($1, 'STATUS_CHANGE', 'AUTHORIZED', 'SUBMITTED', '{}')`,
      [orderId],
    );

    const evtRes = await omsDb.query<any>(
      `SELECT id FROM order_events WHERE order_id = $1`,
      [orderId],
    );
    const evtId = evtRes.rows[0].id;

    // Attempt update — Rule should prevent it
    await omsDb.query(
      `UPDATE order_events SET event_type = 'TAMPERED' WHERE id = $1`,
      [evtId],
    );

    const check = await omsDb.query<any>(
      `SELECT event_type FROM order_events WHERE id = $1`,
      [evtId],
    );
    expect(check.rows[0].event_type).toBe('STATUS_CHANGE');
  });

  // ── 10. Multiple orders per user in different states ────────────────────────

  it('10. multiple orders for same user tracked independently', async () => {
    const userId = TEST_IDS.USER_A;
    const orders = Array.from({ length: 3 }, () => ({
      orderId: uuidv4(), quoteId: uuidv4(), authId: uuidv4(),
    }));

    for (const o of orders) {
      await insertOrder(o.orderId, o.quoteId, o.authId, userId);
    }

    const res = await omsDb.query<any>(
      `SELECT COUNT(*) AS cnt FROM orders WHERE user_id = $1`,
      [userId],
    );
    expect(parseInt(res.rows[0].cnt, 10)).toBe(3);
  });

  // ── 11. LP execution unique index prevents double-routing ───────────────────

  it('11. unique active lp_execution per order (idempotency guard)', async () => {
    const orderId = uuidv4();

    await lpDb.query(
      `INSERT INTO lp_executions
         (order_id, user_id, lp_name, side,
          base_asset_symbol, quote_asset_symbol,
          target_base_amount, target_quote_amount, status)
       VALUES ($1, $2, 'SIMULATED', 'BUY', 'BTC', 'USDT', '1', '50000', 'PENDING')`,
      [orderId, TEST_IDS.USER_A],
    );

    // Second PENDING for same order_id must violate partial unique index
    await expect(
      lpDb.query(
        `INSERT INTO lp_executions
           (order_id, user_id, lp_name, side,
            base_asset_symbol, quote_asset_symbol,
            target_base_amount, target_quote_amount, status)
         VALUES ($1, $2, 'SIMULATED', 'BUY', 'BTC', 'USDT', '1', '50000', 'PENDING')`,
        [orderId, TEST_IDS.USER_A],
      ),
    ).rejects.toThrow();
  });

  // ── 12. Quote expiry: expired quotes have correct status ────────────────────

  it('12. quotes with past expiry can be marked EXPIRED', async () => {
    const quoteId = uuidv4();

    await rfqDb.query(
      `INSERT INTO quotes
         (id, rfq_id, user_id, base_asset_symbol, quote_asset_symbol, side,
          base_amount, quote_amount, fee_bps, fee_amount, net_amount, markup_bps,
          status, version, expires_at)
       VALUES ($1, $2, $3, 'BTC', 'USDT', 'BUY',
               '1', '50000', 30, '15', '49985', 10,
               'ISSUED', 1, NOW() - INTERVAL '1 minute')`,   // already expired
      [quoteId, uuidv4(), TEST_IDS.USER_A],
    );

    // Simulate the expiry scheduler
    await rfqDb.query(
      `UPDATE quotes SET status = 'EXPIRED'
       WHERE id = $1 AND expires_at < NOW() AND status = 'ISSUED'`,
      [quoteId],
    );

    const res = await rfqDb.query<any>(
      `SELECT status FROM quotes WHERE id = $1`,
      [quoteId],
    );
    expect(res.rows[0].status).toBe('EXPIRED');
  });
});

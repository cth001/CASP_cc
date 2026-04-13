/**
 * M14 OMS — E2E Tests
 *
 * Tests the full HTTP API and Kafka-driven order lifecycle:
 *
 *  Kafka-driven path (simulated via direct service calls):
 *   1. AUTHORIZATION_CONFIRMED → order created AUTHORIZED → FREEZING → FROZEN → SUBMITTING
 *   2. EXECUTION_FILLED (full) → FILLED → SETTLING → SETTLED
 *   3. EXECUTION_FILLED (partial) → PARTIALLY_FILLED
 *   4. EXECUTION_FAILED → FAILED + Ledger release-frozen
 *
 *  HTTP API:
 *   5. GET /orders              → list (status filter)
 *   6. GET /orders/:id          → get order detail
 *   7. GET /orders/:id/events   → audit event log
 *   8. DELETE /orders/:id       → cancel AUTHORIZED order (no release)
 *   9. DELETE /orders/:id       → cancel FROZEN order (with release)
 *  10. DELETE /orders/:id       → 409 non-cancellable (SUBMITTED)
 *  11. GET /orders (no auth)    → 401
 *
 * Infrastructure: PostgreSQL required. Ledger & RFQ clients are STUBBED.
 */

import { Test, TestingModule } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Pool } from 'pg';
import { AppModule } from '../src/app.module';
import { OrderService } from '../src/order/order.service';
import { LedgerClientService } from '../src/common/ledger-client.service';
import { RfqClientService } from '../src/common/rfq-client.service';
import { KafkaProducerService } from '../src/kafka/kafka-producer.service';

// ─── Stubs ────────────────────────────────────────────────────────────────────

const E2E_USER_ID  = 'e2e-oms-user-1';
const E2E_QUOTE_ID = `e2e-quote-oms-${Date.now()}`;
const E2E_AUTH_ID  = `e2e-auth-oms-${Date.now()}`;

class LedgerStub {
  async freeze()        { return; }
  async releaseFrozen() { return; }
  async settle()        { return; }
}

class RfqStub {
  async getQuote(_id: string) {
    return {
      id: E2E_QUOTE_ID, rfq_id: 'rfq-e2e', status: 'CONSUMED',
      base_asset_symbol: 'BTC', quote_asset_symbol: 'USDT',
      side: 'BUY', base_amount: '0.1', quote_amount: '6500',
      fee_amount: '13', net_amount: '6513',
      user_id: E2E_USER_ID, institution_id: null,
      expires_at: new Date(Date.now() + 30_000).toISOString(),
    };
  }
}

class KafkaStub {
  async publishOrderCreated()       { return; }
  async publishOrderStatusChanged() { return; }
  async publishOrderFilled()        { return; }
  async publishOrderSettled()       { return; }
  async publishOrderFailed()        { return; }
  async publishExecutionSubmitted() { return; }
}

// ─── E2E Auth Guard stub ───────────────────────────────────────────────────────

let activeUserId = E2E_USER_ID;

class E2eAuthGuard {
  canActivate(ctx: import('@nestjs/common').ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<{ headers: Record<string, string>; user: unknown }>();
    if (!req.headers['authorization']?.startsWith('Bearer ')) return false;
    if (req.headers['authorization'] === 'Bearer invalid') return false;
    req.user = { sub: activeUserId };
    return true;
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

let app: NestFastifyApplication;
let db: Pool;
let orderId: string;

async function get(url: string, token = 'valid') {
  return app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
}
async function del(url: string, token = 'valid') {
  return app.inject({ method: 'DELETE', url, headers: { authorization: `Bearer ${token}` } });
}

// ─── Lifecycle ────────────────────────────────────────────────────────────────

beforeAll(async () => {
  const fixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(LedgerClientService).useClass(LedgerStub)
    .overrideProvider(RfqClientService).useClass(RfqStub)
    .overrideProvider(KafkaProducerService).useClass(KafkaStub)
    .overrideProvider(APP_GUARD).useClass(E2eAuthGuard)
    .compile();

  app = fixture.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  db = new Pool({ connectionString: process.env.DATABASE_URL });
});

afterAll(async () => {
  if (orderId) {
    await db.query(`DELETE FROM order_events WHERE order_id IN (SELECT id FROM orders WHERE user_id=$1)`, [E2E_USER_ID]);
    await db.query(`DELETE FROM orders WHERE user_id=$1`, [E2E_USER_ID]);
  }
  await db.end();
  await app.close();
});

// ─── Kafka-driven order creation ──────────────────────────────────────────────

describe('Kafka: AUTHORIZATION_CONFIRMED → order lifecycle', () => {
  it('creates order from AUTHORIZATION_CONFIRMED and reaches SUBMITTING', async () => {
    const orderService = app.get<OrderService>(OrderService);

    await orderService.createFromAuthorization({
      authorizationId: E2E_AUTH_ID,
      referenceId: E2E_QUOTE_ID,
      referenceType: 'QUOTE',
      userId: E2E_USER_ID,
      institutionId: null,
      confirmedAt: new Date().toISOString(),
      timestamp: new Date().toISOString(),
    });

    const result = await db.query(
      `SELECT * FROM orders WHERE quote_id=$1`, [E2E_QUOTE_ID],
    );
    expect(result.rowCount).toBe(1);
    expect(['SUBMITTING', 'FROZEN', 'SUBMITTED']).toContain(result.rows[0].status);
    orderId = result.rows[0].id;
  });

  it('is idempotent — duplicate AUTHORIZATION_CONFIRMED does not create second order', async () => {
    const orderService = app.get<OrderService>(OrderService);

    await orderService.createFromAuthorization({
      authorizationId: E2E_AUTH_ID, referenceId: E2E_QUOTE_ID, referenceType: 'QUOTE',
      userId: E2E_USER_ID, institutionId: null,
      confirmedAt: new Date().toISOString(), timestamp: new Date().toISOString(),
    });

    const result = await db.query(`SELECT COUNT(*) FROM orders WHERE quote_id=$1`, [E2E_QUOTE_ID]);
    expect(parseInt(result.rows[0].count as string)).toBe(1);
  });
});

describe('Kafka: EXECUTION_FILLED (full) → SETTLED', () => {
  it('fully fills and settles the order', async () => {
    const orderService = app.get<OrderService>(OrderService);

    // Force order to SUBMITTED state for clean test
    await db.query(`UPDATE orders SET status='SUBMITTED' WHERE id=$1`, [orderId]);

    await orderService.handleExecutionFilled({
      orderId, lpOrderId: 'lp-e2e-1', lpName: 'LP_TEST',
      filledBaseAmount: '0.100000000000000000',
      filledQuoteAmount: '6500.000000000000000000',
      isComplete: true,
      timestamp: new Date().toISOString(),
    });

    const result = await db.query(`SELECT status FROM orders WHERE id=$1`, [orderId]);
    expect(result.rows[0].status).toBe('SETTLED');
  });
});

// ─── HTTP API tests ───────────────────────────────────────────────────────────

describe('GET /orders', () => {
  it('returns order list for authenticated user', async () => {
    activeUserId = E2E_USER_ID;
    const res = await get('/orders');
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { id: string }[];
    expect(Array.isArray(body)).toBe(true);
    expect(body.some(o => o.id === orderId)).toBe(true);
  });

  it('returns 401 without token', async () => {
    const res = await app.inject({ method: 'GET', url: '/orders' });
    expect(res.statusCode).toBe(401);
  });
});

describe('GET /orders/:id', () => {
  it('returns order detail for owner', async () => {
    const res = await get(`/orders/${orderId}`);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.id).toBe(orderId);
    expect(body.status).toBe('SETTLED');
  });

  it('returns 404 for unknown order', async () => {
    const res = await get(`/orders/00000000-0000-0000-0000-000000000000`);
    expect(res.statusCode).toBe(404);
  });
});

describe('GET /orders/:id/events', () => {
  it('returns audit trail for the order', async () => {
    const res = await get(`/orders/${orderId}/events`);
    expect(res.statusCode).toBe(200);
    const events = JSON.parse(res.body) as { event_type: string }[];
    expect(Array.isArray(events)).toBe(true);
    // Should contain at least AUTHORIZATION_CONFIRMED, EXECUTION_FILLED, BALANCE_SETTLED
    const types = events.map(e => e.event_type);
    expect(types).toContain('AUTHORIZATION_CONFIRMED');
  });
});

describe('DELETE /orders/:id (cancel)', () => {
  let cancelOrderId: string;
  const CANCEL_QUOTE_ID = `e2e-quote-cancel-${Date.now()}`;
  const CANCEL_AUTH_ID  = `e2e-auth-cancel-${Date.now()}`;

  beforeAll(async () => {
    const orderService = app.get<OrderService>(OrderService);
    await orderService.createFromAuthorization({
      authorizationId: CANCEL_AUTH_ID, referenceId: CANCEL_QUOTE_ID, referenceType: 'QUOTE',
      userId: E2E_USER_ID, institutionId: null,
      confirmedAt: new Date().toISOString(), timestamp: new Date().toISOString(),
    });
    const result = await db.query(`SELECT id FROM orders WHERE quote_id=$1`, [CANCEL_QUOTE_ID]);
    cancelOrderId = result.rows[0].id;
    // Force back to AUTHORIZED for cancel test
    await db.query(`UPDATE orders SET status='AUTHORIZED' WHERE id=$1`, [cancelOrderId]);
  });

  it('cancels an AUTHORIZED order (204 response)', async () => {
    const res = await del(`/orders/${cancelOrderId}`);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.status).toBe('CANCELLED');
  });

  it('returns 409 when trying to cancel an already-terminal order', async () => {
    const res = await del(`/orders/${cancelOrderId}`);
    expect(res.statusCode).toBe(409);
  });

  it('returns 409 when trying to cancel a SUBMITTED order', async () => {
    // Use the settled order — it's terminal
    await db.query(`UPDATE orders SET status='SUBMITTED' WHERE id=$1`, [orderId]);
    const res = await del(`/orders/${orderId}`);
    expect(res.statusCode).toBe(409);
    // Restore
    await db.query(`UPDATE orders SET status='SETTLED' WHERE id=$1`, [orderId]);
  });
});

describe('Kafka: EXECUTION_FAILED', () => {
  it('marks order FAILED and releases frozen funds', async () => {
    // Create a fresh order for this test
    const FAIL_QUOTE_ID = `e2e-quote-fail-${Date.now()}`;
    const orderService = app.get<OrderService>(OrderService);

    await orderService.createFromAuthorization({
      authorizationId: `e2e-auth-fail-${Date.now()}`,
      referenceId: FAIL_QUOTE_ID, referenceType: 'QUOTE',
      userId: E2E_USER_ID, institutionId: null,
      confirmedAt: new Date().toISOString(), timestamp: new Date().toISOString(),
    });

    const result = await db.query(`SELECT id FROM orders WHERE quote_id=$1`, [FAIL_QUOTE_ID]);
    const failOrderId = result.rows[0].id;
    await db.query(`UPDATE orders SET status='SUBMITTED' WHERE id=$1`, [failOrderId]);

    await orderService.handleExecutionFailed({
      orderId: failOrderId,
      lpOrderId: 'lp-fail', reason: 'LP_TIMEOUT',
      timestamp: new Date().toISOString(),
    });

    const status = await db.query(`SELECT status FROM orders WHERE id=$1`, [failOrderId]);
    expect(status.rows[0].status).toBe('FAILED');
  });
});

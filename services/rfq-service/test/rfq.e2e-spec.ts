/**
 * M12 RFQ & Quote Service — End-to-End Tests
 *
 * Requires:
 *   - PostgreSQL reachable at TEST_DATABASE_URL
 *   - Redis reachable at TEST_REDIS_URL
 *   - Kafka reachable at TEST_KAFKA_BROKERS (or mocked)
 *   - Schema seeded: assets, users, rfq_requests, quotes, quote_pricing_snapshots tables
 *
 * Run: jest --config test/jest-e2e.json
 */

import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { Pool } from 'pg';

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Minimal JWT-like token header for the test user. In E2E, we mock AuthGuard. */
const CUSTOMER_HEADERS = {
  authorization: 'Bearer test-customer-jwt',
  'content-type': 'application/json',
};
const TRADER_HEADERS = {
  authorization: 'Bearer test-trader-jwt',
  'content-type': 'application/json',
};
const SERVICE_HEADERS = {
  'x-service-key': process.env.RFQ_SERVICE_API_KEY ?? 'test-service-key',
  'content-type': 'application/json',
};

// ─── Test Suite ───────────────────────────────────────────────────────────────

describe('RFQ Service E2E', () => {
  let app: INestApplication;
  let db: Pool;

  // Seeded IDs (created in beforeAll)
  let customerUserId: string;
  let traderUserId: string;
  let btcAssetId: string;
  let usdtAssetId: string;

  // IDs accumulated during test flow
  let rfqId: string;
  let quoteId: string;
  let replacedQuoteId: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideGuard('AuthGuard') // use test setup's auth mock if configured
      .useValue({
        canActivate: (ctx: { switchToHttp: () => { getRequest: () => { headers: Record<string, string>; user: { sub: string; isServiceCall?: boolean } } } }) => {
          const req = ctx.switchToHttp().getRequest<{
            headers: Record<string, string>;
            user: { sub: string; isServiceCall?: boolean };
          }>();
          const auth = req.headers['authorization'];
          const svcKey = req.headers['x-service-key'];
          if (svcKey) {
            req.user = { sub: 'service', isServiceCall: true };
            return true;
          }
          if (auth?.includes('customer')) {
            req.user = { sub: customerUserId ?? 'customer-1' };
          } else if (auth?.includes('trader')) {
            req.user = { sub: traderUserId ?? 'trader-1' };
          } else {
            return false;
          }
          return true;
        },
      })
      .compile();

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    // Seed test data
    db = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await seedTestData();
  });

  afterAll(async () => {
    await cleanupTestData();
    await db.end();
    await app.close();
  });

  // ─── Seed / Cleanup ───────────────────────────────────────────

  async function seedTestData() {
    // Users
    const cu = await db.query(
      `INSERT INTO users (email, password_hash, user_type, status, is_internal)
       VALUES ('e2e-customer@casp.test', 'hashed', 'INDIVIDUAL', 'ACTIVE', false)
       ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email
       RETURNING id`,
    );
    customerUserId = cu.rows[0].id as string;

    const tu = await db.query(
      `INSERT INTO users (email, password_hash, user_type, status, is_internal)
       VALUES ('e2e-trader@casp.test', 'hashed', 'INTERNAL', 'ACTIVE', true)
       ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email
       RETURNING id`,
    );
    traderUserId = tu.rows[0].id as string;

    // Assets
    const btc = await db.query(
      `INSERT INTO assets (symbol, name, asset_type, is_active)
       VALUES ('E2E-BTC', 'E2E Bitcoin', 'CRYPTO', true)
       ON CONFLICT (symbol) DO UPDATE SET symbol = EXCLUDED.symbol
       RETURNING id`,
    );
    btcAssetId = btc.rows[0].id as string;

    const usdt = await db.query(
      `INSERT INTO assets (symbol, name, asset_type, is_active)
       VALUES ('E2E-USDT', 'E2E Tether', 'STABLECOIN', true)
       ON CONFLICT (symbol) DO UPDATE SET symbol = EXCLUDED.symbol
       RETURNING id`,
    );
    usdtAssetId = usdt.rows[0].id as string;
  }

  async function cleanupTestData() {
    // Clean up in reverse FK order
    await db.query(
      `DELETE FROM quote_pricing_snapshots
       WHERE quote_id IN (SELECT id FROM quotes WHERE rfq_id IN (
         SELECT id FROM rfq_requests WHERE user_id = $1 OR user_id = $2
       ))`,
      [customerUserId, traderUserId],
    );
    await db.query(
      `DELETE FROM quotes
       WHERE rfq_id IN (SELECT id FROM rfq_requests WHERE user_id = $1 OR user_id = $2)`,
      [customerUserId, traderUserId],
    );
    await db.query(
      `DELETE FROM rfq_requests WHERE user_id = $1 OR user_id = $2`,
      [customerUserId, traderUserId],
    );
    await db.query(
      `DELETE FROM assets WHERE symbol IN ('E2E-BTC','E2E-USDT')`,
    );
    await db.query(
      `DELETE FROM users WHERE email IN ('e2e-customer@casp.test','e2e-trader@casp.test')`,
    );
  }

  // ─── RFQ Flow ─────────────────────────────────────────────────

  describe('RFQ Lifecycle', () => {
    it('POST /rfq — creates an RFQ in PENDING status', async () => {
      const res = await request(app.getHttpServer())
        .post('/rfq')
        .set(CUSTOMER_HEADERS)
        .send({
          baseAssetId: btcAssetId,
          quoteAssetId: usdtAssetId,
          side: 'SELL',
          baseAmount: '1',
          sourceChannel: 'WEB',
        });

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('PENDING');
      expect(res.body.base_asset_id).toBe(btcAssetId);
      rfqId = res.body.id as string;
    });

    it('GET /rfq/my — lists the customer's RFQs', async () => {
      const res = await request(app.getHttpServer())
        .get('/rfq/my')
        .set(CUSTOMER_HEADERS);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.some((r: { id: string }) => r.id === rfqId)).toBe(true);
    });

    it('GET /rfq/:id — returns the RFQ by ID', async () => {
      const res = await request(app.getHttpServer())
        .get(`/rfq/${rfqId}`)
        .set(CUSTOMER_HEADERS);

      expect(res.status).toBe(200);
      expect(res.body.id).toBe(rfqId);
    });

    it('POST /rfq/:id/assign — assigns a trader to the RFQ', async () => {
      const res = await request(app.getHttpServer())
        .post(`/rfq/${rfqId}/assign`)
        .set(SERVICE_HEADERS)
        .send({ traderId: traderUserId, agentType: 'HUMAN' });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ASSIGNED');
      expect(res.body.assigned_trader_id).toBe(traderUserId);
    });

    it('GET /rfq/queue/pending — shows ASSIGNED RFQ in trader queue', async () => {
      const res = await request(app.getHttpServer())
        .get('/rfq/queue/pending')
        .set(TRADER_HEADERS);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.some((r: { id: string }) => r.id === rfqId)).toBe(true);
    });
  });

  // ─── Quote Flow ───────────────────────────────────────────────

  describe('Quote Lifecycle', () => {
    const pricingSnapshot = {
      lpId: 'lp-coinbase-prime',
      lpBid: '64980.00',
      lpAsk: '65020.00',
      lpSpread: '40.00',
      lpDataTimestamp: new Date().toISOString(),
      midPrice: '65000.00',
      rawPricingData: {},
    };

    it('POST /quotes — issues a quote for the ASSIGNED RFQ', async () => {
      const res = await request(app.getHttpServer())
        .post('/quotes')
        .set(TRADER_HEADERS)
        .send({
          rfqId,
          baseAmount: '1',
          quoteAmount: '65000',
          markupBps: 15,
          feeBps: 10,
          ttlSeconds: 60,
          pricingSnapshot,
        });

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('ISSUED');
      expect(res.body.rfq_id).toBe(rfqId);
      expect(parseFloat(res.body.fee_amount)).toBeGreaterThan(0);
      expect(parseFloat(res.body.net_amount)).toBeLessThan(65000);
      quoteId = res.body.id as string;
    });

    it('GET /rfq/:id — RFQ should now be QUOTED', async () => {
      const res = await request(app.getHttpServer())
        .get(`/rfq/${rfqId}`)
        .set(CUSTOMER_HEADERS);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('QUOTED');
    });

    it('GET /quotes/:id — returns the issued quote', async () => {
      const res = await request(app.getHttpServer())
        .get(`/quotes/${quoteId}`)
        .set(CUSTOMER_HEADERS);

      expect(res.status).toBe(200);
      expect(res.body.id).toBe(quoteId);
      expect(res.body.status).toBe('ISSUED');
    });

    it('GET /quotes/:id/snapshot — returns the immutable pricing snapshot', async () => {
      const res = await request(app.getHttpServer())
        .get(`/quotes/${quoteId}/snapshot`)
        .set(CUSTOMER_HEADERS);

      expect(res.status).toBe(200);
      expect(res.body.quote_id).toBe(quoteId);
      expect(res.body.lp_id).toBe('lp-coinbase-prime');
      expect(res.body.mid_price).toBeDefined();
    });

    it('POST /quotes/:id/view — transitions quote ISSUED → VIEWED', async () => {
      const res = await request(app.getHttpServer())
        .post(`/quotes/${quoteId}/view`)
        .set(CUSTOMER_HEADERS);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('VIEWED');
      expect(res.body.viewed_at).toBeTruthy();
    });

    it('POST /quotes/:id/view — is idempotent when already VIEWED', async () => {
      const res = await request(app.getHttpServer())
        .post(`/quotes/${quoteId}/view`)
        .set(CUSTOMER_HEADERS);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('VIEWED');
    });

    // ─── Replace flow ──────────────────────────────────────────

    it('POST /quotes/:id/replace — issues v2 quote, old quote becomes REPLACED', async () => {
      replacedQuoteId = quoteId;

      const res = await request(app.getHttpServer())
        .post(`/quotes/${quoteId}/replace`)
        .set(TRADER_HEADERS)
        .send({
          rfqId,
          baseAmount: '1',
          quoteAmount: '65500', // new price
          markupBps: 15,
          feeBps: 10,
          ttlSeconds: 60,
          replacesQuoteId: quoteId,
          pricingSnapshot: { ...pricingSnapshot, midPrice: '65500.00' },
        });

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('ISSUED');
      expect(res.body.version).toBe(2);
      expect(res.body.replaces_quote_id).toBe(quoteId);
      quoteId = res.body.id as string; // track new quote ID
    });

    it('GET /quotes/:id — old quote should be REPLACED', async () => {
      const res = await request(app.getHttpServer())
        .get(`/quotes/${replacedQuoteId}`)
        .set(CUSTOMER_HEADERS);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('REPLACED');
      expect(res.body.replaced_by_id).toBe(quoteId);
    });

    it('GET /quotes/rfq/:rfqId — lists all quote versions, v2 first', async () => {
      const res = await request(app.getHttpServer())
        .get(`/quotes/rfq/${rfqId}`)
        .set(CUSTOMER_HEADERS);

      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(2);
      // Ordered by version DESC
      expect(res.body[0].version).toBe(2);
      expect(res.body[1].version).toBe(1);
    });

    // ─── Consume flow ──────────────────────────────────────────

    it('POST /quotes/:id/consume — consumes the live (v2) quote', async () => {
      const res = await request(app.getHttpServer())
        .post(`/quotes/${quoteId}/consume`)
        .set(SERVICE_HEADERS); // M13 service call

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('CONSUMED');
      expect(res.body.consumed_at).toBeTruthy();
    });

    it('GET /quotes/:id — consumed quote has correct state', async () => {
      const res = await request(app.getHttpServer())
        .get(`/quotes/${quoteId}`)
        .set(CUSTOMER_HEADERS);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('CONSUMED');
    });
  });

  // ─── Invalidation Flow ────────────────────────────────────────

  describe('Quote Invalidation', () => {
    let invalidationRfqId: string;
    let invalidationQuoteId: string;

    it('should issue a fresh RFQ + quote for invalidation test', async () => {
      // Create RFQ
      const rfqRes = await request(app.getHttpServer())
        .post('/rfq')
        .set(CUSTOMER_HEADERS)
        .send({
          baseAssetId: btcAssetId,
          quoteAssetId: usdtAssetId,
          side: 'BUY',
          quoteAmount: '5000',
        });
      expect(rfqRes.status).toBe(201);
      invalidationRfqId = rfqRes.body.id as string;

      // Assign
      await request(app.getHttpServer())
        .post(`/rfq/${invalidationRfqId}/assign`)
        .set(SERVICE_HEADERS)
        .send({ traderId: traderUserId });

      // Issue quote
      const quoteRes = await request(app.getHttpServer())
        .post('/quotes')
        .set(TRADER_HEADERS)
        .send({
          rfqId: invalidationRfqId,
          baseAmount: '0.0769',
          quoteAmount: '5000',
          ttlSeconds: 60,
          pricingSnapshot: {
            lpId: 'lp-test',
            lpDataTimestamp: new Date().toISOString(),
            midPrice: '65000.00',
            rawPricingData: {},
          },
        });
      expect(quoteRes.status).toBe(201);
      invalidationQuoteId = quoteRes.body.id as string;
    });

    it('DELETE /quotes/:id — invalidates a live quote', async () => {
      const res = await request(app.getHttpServer())
        .delete(`/quotes/${invalidationQuoteId}`)
        .set(TRADER_HEADERS);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('INVALIDATED');
      expect(res.body.invalidation_reason).toBe('TRADER_CANCELLED');
    });

    it('GET /quotes/:id — invalidated quote has correct state', async () => {
      const res = await request(app.getHttpServer())
        .get(`/quotes/${invalidationQuoteId}`)
        .set(CUSTOMER_HEADERS);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('INVALIDATED');
    });
  });

  // ─── Validation & Error Cases ─────────────────────────────────

  describe('Validation', () => {
    it('POST /rfq — 400 when both baseAmount and quoteAmount provided', async () => {
      const res = await request(app.getHttpServer())
        .post('/rfq')
        .set(CUSTOMER_HEADERS)
        .send({
          baseAssetId: btcAssetId,
          quoteAssetId: usdtAssetId,
          side: 'SELL',
          baseAmount: '1',
          quoteAmount: '65000',
        });
      expect(res.status).toBe(400);
    });

    it('POST /rfq — 400 when base and quote assets are identical', async () => {
      const res = await request(app.getHttpServer())
        .post('/rfq')
        .set(CUSTOMER_HEADERS)
        .send({
          baseAssetId: btcAssetId,
          quoteAssetId: btcAssetId,
          side: 'SELL',
          baseAmount: '1',
        });
      expect(res.status).toBe(400);
    });

    it('GET /rfq/:id — 404 for nonexistent RFQ', async () => {
      const res = await request(app.getHttpServer())
        .get('/rfq/00000000-0000-0000-0000-000000000000')
        .set(CUSTOMER_HEADERS);
      expect(res.status).toBe(404);
    });

    it('GET /quotes/:id — 404 for nonexistent quote', async () => {
      const res = await request(app.getHttpServer())
        .get('/quotes/00000000-0000-0000-0000-000000000000')
        .set(CUSTOMER_HEADERS);
      expect(res.status).toBe(404);
    });

    it('POST /rfq — 401 without auth header', async () => {
      const res = await request(app.getHttpServer())
        .post('/rfq')
        .send({
          baseAssetId: btcAssetId,
          quoteAssetId: usdtAssetId,
          side: 'SELL',
          baseAmount: '1',
        });
      expect(res.status).toBe(401);
    });
  });

  // ─── Pricing Snapshot Immutability ────────────────────────────

  describe('Pricing snapshot immutability', () => {
    it('snapshot should have no updated_at column', async () => {
      const res = await request(app.getHttpServer())
        .get(`/quotes/${quoteId}/snapshot`)
        .set(CUSTOMER_HEADERS);

      // If the DB schema is correct, there is no updated_at on quote_pricing_snapshots
      expect(res.body).not.toHaveProperty('updated_at');
      expect(res.body).toHaveProperty('created_at');
    });
  });
});

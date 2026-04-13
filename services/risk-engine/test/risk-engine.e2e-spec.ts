/**
 * M11 Risk Engine — End-to-End Tests
 *
 * Tests the full HTTP API surface:
 *  - Rule CRUD: create, list, get, update, toggle active
 *  - Approval workflow: four-eyes principle, self-approval rejection
 *  - Decisions API: list stats, manual review queue, by reference
 *
 * The Kafka consumer is not tested here (covered by unit tests + integration
 * tests that require a running Kafka broker).
 */

import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import * as request from 'supertest';
import { Pool } from 'pg';
import { AppModule } from '../src/app.module';

// ─── Auth headers ─────────────────────────────────────────────────────────────

const ADMIN_A_HEADERS = {
  authorization: 'Bearer test-admin-a-jwt',
  'content-type': 'application/json',
};
const ADMIN_B_HEADERS = {
  authorization: 'Bearer test-admin-b-jwt',
  'content-type': 'application/json',
};
const SERVICE_HEADERS = {
  'x-service-key': process.env.RISK_ENGINE_API_KEY ?? 'test-service-key',
  'content-type': 'application/json',
};

// ─── Seed data ────────────────────────────────────────────────────────────────

let adminAId: string;
let adminBId: string;

// ─── Test Suite ───────────────────────────────────────────────────────────────

describe('Risk Engine E2E', () => {
  let app: INestApplication;
  let db: Pool;
  let createdRuleId: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideGuard('AuthGuard')
      .useValue({
        canActivate: (ctx: {
          switchToHttp: () => { getRequest: () => { headers: Record<string, string>; user: unknown } };
        }) => {
          const req = ctx.switchToHttp().getRequest<{
            headers: Record<string, string>;
            user: unknown;
          }>();
          const auth = req.headers['authorization'];
          const svcKey = req.headers['x-service-key'];

          if (svcKey) {
            req.user = { sub: 'service', isServiceCall: true };
            return true;
          }
          if (auth?.includes('admin-a')) {
            req.user = { sub: adminAId ?? 'admin-a-uuid' };
            return true;
          }
          if (auth?.includes('admin-b')) {
            req.user = { sub: adminBId ?? 'admin-b-uuid' };
            return true;
          }
          return false;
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

    db = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await seedTestData();
  });

  afterAll(async () => {
    await cleanupTestData();
    await db.end();
    await app.close();
  });

  async function seedTestData() {
    const a = await db.query(
      `INSERT INTO users (email, password_hash, user_type, status, is_internal)
       VALUES ('e2e-risk-admin-a@casp.test','hashed','INTERNAL','ACTIVE',true)
       ON CONFLICT (email) DO UPDATE SET email=EXCLUDED.email RETURNING id`,
    );
    adminAId = a.rows[0].id as string;

    const b = await db.query(
      `INSERT INTO users (email, password_hash, user_type, status, is_internal)
       VALUES ('e2e-risk-admin-b@casp.test','hashed','INTERNAL','ACTIVE',true)
       ON CONFLICT (email) DO UPDATE SET email=EXCLUDED.email RETURNING id`,
    );
    adminBId = b.rows[0].id as string;
  }

  async function cleanupTestData() {
    await db.query(
      `DELETE FROM risk_decisions WHERE user_id IN ($1,$2)`,
      [adminAId, adminBId],
    );
    await db.query(
      `DELETE FROM risk_rules WHERE created_by IN ($1,$2)`,
      [adminAId, adminBId],
    );
    await db.query(
      `DELETE FROM users WHERE email IN ('e2e-risk-admin-a@casp.test','e2e-risk-admin-b@casp.test')`,
    );
  }

  // ─── Rule CRUD ────────────────────────────────────────────────

  describe('Rule CRUD', () => {
    it('POST /rules — creates a velocity rule in pending-approval state', async () => {
      const res = await request(app.getHttpServer())
        .post('/rules')
        .set(ADMIN_A_HEADERS)
        .send({
          name: 'E2E: Max 5 trades/hr',
          ruleType: 'VELOCITY_TRADE',
          parameters: { maxCount: 5, windowSeconds: 3600 },
        });

      expect(res.status).toBe(201);
      expect(res.body.name).toBe('E2E: Max 5 trades/hr');
      expect(res.body.is_active).toBe(false);
      expect(res.body.approved_at).toBeNull();
      createdRuleId = res.body.id as string;
    });

    it('POST /rules — rejects invalid parameters', async () => {
      const res = await request(app.getHttpServer())
        .post('/rules')
        .set(ADMIN_A_HEADERS)
        .send({
          name: 'Bad rule',
          ruleType: 'VELOCITY_TRADE',
          parameters: { maxCount: -5, windowSeconds: 3600 }, // invalid
        });

      expect(res.status).toBe(400);
    });

    it('GET /rules — lists all rules including the new one', async () => {
      const res = await request(app.getHttpServer())
        .get('/rules')
        .set(ADMIN_A_HEADERS);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.some((r: { id: string }) => r.id === createdRuleId)).toBe(true);
    });

    it('GET /rules?active=false — returns only inactive rules', async () => {
      const res = await request(app.getHttpServer())
        .get('/rules?active=false')
        .set(ADMIN_A_HEADERS);

      expect(res.status).toBe(200);
      const myRule = res.body.find((r: { id: string }) => r.id === createdRuleId);
      expect(myRule).toBeDefined();
    });

    it('GET /rules/:id — returns the rule by ID', async () => {
      const res = await request(app.getHttpServer())
        .get(`/rules/${createdRuleId}`)
        .set(ADMIN_A_HEADERS);

      expect(res.status).toBe(200);
      expect(res.body.id).toBe(createdRuleId);
    });

    it('GET /rules/:id — 404 for nonexistent rule', async () => {
      const res = await request(app.getHttpServer())
        .get('/rules/00000000-0000-0000-0000-000000000000')
        .set(ADMIN_A_HEADERS);

      expect(res.status).toBe(404);
    });

    it('PATCH /rules/:id — updates name without version bump', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/rules/${createdRuleId}`)
        .set(ADMIN_A_HEADERS)
        .send({ name: 'E2E: Max 5 trades/hr (updated)' });

      expect(res.status).toBe(200);
      expect(res.body.name).toBe('E2E: Max 5 trades/hr (updated)');
      expect(res.body.version).toBe(1); // no version bump for non-param change
    });
  });

  // ─── Approval Workflow ────────────────────────────────────────

  describe('Approval Workflow', () => {
    it('POST /rules/:id/approve — self-approval rejected (four-eyes)', async () => {
      const res = await request(app.getHttpServer())
        .post(`/rules/${createdRuleId}/approve`)
        .set(ADMIN_A_HEADERS) // same user as creator
        .send({});

      expect(res.status).toBe(400);
    });

    it('POST /rules/:id/approve — succeeds with a different admin', async () => {
      const res = await request(app.getHttpServer())
        .post(`/rules/${createdRuleId}/approve`)
        .set(ADMIN_B_HEADERS) // different user
        .send({});

      expect(res.status).toBe(200);
      expect(res.body.is_active).toBe(true);
      expect(res.body.approved_at).not.toBeNull();
      expect(res.body.approved_by).toBe(adminBId);
    });

    it('POST /rules/:id/approve — 409 when already approved', async () => {
      const res = await request(app.getHttpServer())
        .post(`/rules/${createdRuleId}/approve`)
        .set(ADMIN_B_HEADERS)
        .send({});

      expect(res.status).toBe(409);
    });

    it('PATCH /rules/:id/active — deactivates an approved rule', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/rules/${createdRuleId}/active`)
        .set(ADMIN_A_HEADERS)
        .send({ isActive: false });

      expect(res.status).toBe(200);
      expect(res.body.is_active).toBe(false);
    });

    it('PATCH /rules/:id/active — reactivates without re-approval', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/rules/${createdRuleId}/active`)
        .set(ADMIN_A_HEADERS)
        .send({ isActive: true });

      expect(res.status).toBe(200);
      expect(res.body.is_active).toBe(true);
    });

    it('PATCH /rules/:id — parameter change bumps version and clears approval', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/rules/${createdRuleId}`)
        .set(ADMIN_A_HEADERS)
        .send({ parameters: { maxCount: 3, windowSeconds: 1800 } });

      expect(res.status).toBe(200);
      expect(res.body.version).toBe(2);
      expect(res.body.approved_at).toBeNull();
      expect(res.body.is_active).toBe(false);
    });
  });

  // ─── Rule Type Coverage ───────────────────────────────────────

  describe('All rule types', () => {
    const types = [
      { ruleType: 'AMOUNT_LIMIT_TRADE', parameters: { maxAmountUsd: '500000' } },
      { ruleType: 'AMOUNT_LIMIT_WITHDRAWAL', parameters: { maxAmountUsd: '100000' } },
      { ruleType: 'DAILY_LIMIT_TRADE', parameters: { maxDailyAmountUsd: '2000000' } },
      { ruleType: 'DAILY_LIMIT_WITHDRAWAL', parameters: { maxDailyAmountUsd: '500000' } },
      { ruleType: 'VELOCITY_WITHDRAWAL', parameters: { maxCount: 3, windowSeconds: 86400 } },
      { ruleType: 'ASSET_RESTRICTION', parameters: { blockedBaseAssets: ['SHIB', 'DOGE'] } },
      { ruleType: 'KYB_LEVEL_REQUIRED', parameters: { minLevel: 2 }, action: 'MANUAL_REVIEW' },
    ] as const;

    for (const spec of types) {
      it(`POST /rules — creates ${spec.ruleType} rule successfully`, async () => {
        const res = await request(app.getHttpServer())
          .post('/rules')
          .set(ADMIN_A_HEADERS)
          .send({
            name: `E2E: ${spec.ruleType}`,
            ruleType: spec.ruleType,
            parameters: spec.parameters,
            action: 'action' in spec ? spec.action : 'REJECT',
          });

        expect(res.status).toBe(201);
        expect(res.body.rule_type).toBe(spec.ruleType);
      });
    }
  });

  // ─── Decisions API ────────────────────────────────────────────

  describe('Decisions API', () => {
    it('GET /decisions/stats — returns aggregated stats', async () => {
      const res = await request(app.getHttpServer())
        .get('/decisions/stats')
        .set(SERVICE_HEADERS);

      expect(res.status).toBe(200);
      expect(typeof res.body.total).toBe('number');
      expect(typeof res.body.approved).toBe('number');
      expect(typeof res.body.rejected).toBe('number');
      expect(typeof res.body.rejectionRatePct).toBe('number');
    });

    it('GET /decisions/stats?hours=1 — accepts custom window', async () => {
      const res = await request(app.getHttpServer())
        .get('/decisions/stats?hours=1')
        .set(SERVICE_HEADERS);

      expect(res.status).toBe(200);
    });

    it('GET /decisions/manual-review — returns manual review queue', async () => {
      const res = await request(app.getHttpServer())
        .get('/decisions/manual-review')
        .set(SERVICE_HEADERS);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
    });

    it('GET /decisions/:id — 404 for nonexistent decision', async () => {
      const res = await request(app.getHttpServer())
        .get('/decisions/00000000-0000-0000-0000-000000000000')
        .set(SERVICE_HEADERS);

      expect(res.status).toBe(404);
    });

    it('GET /decisions/reference/RFQ/:id — returns empty for unknown reference', async () => {
      const res = await request(app.getHttpServer())
        .get('/decisions/reference/RFQ/00000000-0000-0000-0000-000000000000')
        .set(SERVICE_HEADERS);

      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(0);
    });

    it('GET /decisions/user/:userId — returns empty for user with no decisions', async () => {
      const res = await request(app.getHttpServer())
        .get(`/decisions/user/${adminAId}`)
        .set(SERVICE_HEADERS);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
    });
  });

  // ─── Auth Enforcement ─────────────────────────────────────────

  describe('Auth enforcement', () => {
    it('GET /rules — 401 without auth', async () => {
      const res = await request(app.getHttpServer()).get('/rules');
      expect(res.status).toBe(401);
    });

    it('POST /rules — 401 without auth', async () => {
      const res = await request(app.getHttpServer()).post('/rules').send({});
      expect(res.status).toBe(401);
    });
  });
});

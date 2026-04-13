/**
 * E2E Tests for Config Service
 *
 * Prerequisites (run via docker:dev before E2E):
 *   - PostgreSQL running on localhost:5432 (casp_test DB)
 *   - Redis running on localhost:6379
 *   - Kafka running on localhost:9092
 *
 * Run: pnpm --filter @casp/config-service test:e2e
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

// ── Helpers ───────────────────────────────────────────────────
const makeServiceToken = () =>
  // In tests, hash is compared against process.env.CONFIG_SERVICE_API_KEY_HASH
  // We set the hash in test env so we can pass a known key
  process.env.TEST_SERVICE_KEY ?? 'test-service-api-key-for-e2e';

describe('Config Service E2E', () => {
  let app: INestApplication;
  let pool: Pool;
  const serviceKey = makeServiceToken();

  // ── Setup ───────────────────────────────────────────────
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

    pool = new Pool({ connectionString: process.env.DATABASE_URL });

    // Seed test data
    await pool.query(`
      INSERT INTO config_entries
        (config_key, config_group, value, value_type, description, created_by)
      VALUES
        ('e2e.test_key', 'TEST', '42', 'INTEGER', 'E2E test entry', '00000000-0000-0000-0000-000000000001')
      ON CONFLICT (config_key) DO UPDATE SET value = '42'
    `);
  });

  afterAll(async () => {
    // Cleanup test data
    await pool.query(`DELETE FROM config_entries WHERE config_group = 'TEST'`);
    await pool.end();
    await app.close();
  });

  // ── GET /configs ──────────────────────────────────────────
  describe('GET /configs', () => {
    it('should return list of configs', async () => {
      const res = await request(app.getHttpServer())
        .get('/configs')
        .set('X-Service-Key', serviceKey)
        .expect(200);

      expect(res.body.success).toBe(true);
      expect(Array.isArray(res.body.data)).toBe(true);
    });

    it('should filter by group', async () => {
      const res = await request(app.getHttpServer())
        .get('/configs?group=TEST')
        .set('X-Service-Key', serviceKey)
        .expect(200);

      expect(res.body.data.every((c: any) => c.configGroup === 'TEST')).toBe(true);
    });

    it('should return 401 without auth', async () => {
      await request(app.getHttpServer()).get('/configs').expect(401);
    });
  });

  // ── GET /configs/:key ─────────────────────────────────────
  describe('GET /configs/:key', () => {
    it('should return specific config entry', async () => {
      const res = await request(app.getHttpServer())
        .get('/configs/e2e.test_key')
        .set('X-Service-Key', serviceKey)
        .expect(200);

      expect(res.body.data.configKey).toBe('e2e.test_key');
      expect(res.body.data.value).toBe(42);
    });

    it('should return 404 for unknown key', async () => {
      await request(app.getHttpServer())
        .get('/configs/totally.nonexistent.key')
        .set('X-Service-Key', serviceKey)
        .expect(404);
    });
  });

  // ── GET /configs/:key/value ───────────────────────────────
  describe('GET /configs/:key/value', () => {
    it('should return resolved cached value', async () => {
      const res = await request(app.getHttpServer())
        .get('/configs/e2e.test_key/value')
        .set('X-Service-Key', serviceKey)
        .expect(200);

      expect(res.body.data.key).toBe('e2e.test_key');
      expect(res.body.data.value).toBeDefined();
    });
  });

  // ── POST /configs ─────────────────────────────────────────
  describe('POST /configs', () => {
    const newKey = 'e2e.new_config';

    afterEach(async () => {
      await pool.query(`DELETE FROM config_entries WHERE config_key = $1`, [newKey]);
    });

    it('should create a new config entry', async () => {
      const res = await request(app.getHttpServer())
        .post('/configs')
        .set('X-Service-Key', serviceKey)
        .send({
          configKey: newKey,
          configGroup: 'TEST',
          value: 'hello',
          valueType: 'STRING',
          description: 'E2E created entry',
        })
        .expect(201);

      expect(res.body.data.configKey).toBe(newKey);
      expect(res.body.data.value).toBe('hello');
    });

    it('should return 400 for missing required fields', async () => {
      await request(app.getHttpServer())
        .post('/configs')
        .set('X-Service-Key', serviceKey)
        .send({ configKey: 'missing.fields' })
        .expect(400);
    });
  });

  // ── PUT /configs/:key ─────────────────────────────────────
  describe('PUT /configs/:key', () => {
    it('should update config value and increment version', async () => {
      // Get current version
      const before = await request(app.getHttpServer())
        .get('/configs/e2e.test_key')
        .set('X-Service-Key', serviceKey)
        .expect(200);

      const versionBefore = before.body.data.version;

      const res = await request(app.getHttpServer())
        .put('/configs/e2e.test_key')
        .set('X-Service-Key', serviceKey)
        .send({ value: 99, changeReason: 'E2E update test' })
        .expect(200);

      expect(res.body.data.value).toBe(99);
      expect(res.body.data.version).toBe(versionBefore + 1);

      // Restore original value
      await request(app.getHttpServer())
        .put('/configs/e2e.test_key')
        .set('X-Service-Key', serviceKey)
        .send({ value: 42, changeReason: 'Restore E2E value' });
    });

    it('should return 404 for non-existent key', async () => {
      await request(app.getHttpServer())
        .put('/configs/nonexistent.key')
        .set('X-Service-Key', serviceKey)
        .send({ value: 1, changeReason: 'test' })
        .expect(404);
    });
  });

  // ── System Mode ───────────────────────────────────────────
  describe('GET /system-mode', () => {
    it('should return current system mode', async () => {
      const res = await request(app.getHttpServer())
        .get('/system-mode')
        .set('X-Service-Key', serviceKey)
        .expect(200);

      expect(res.body.data.mode).toMatch(/^(NORMAL|DEGRADED|READ_ONLY|EMERGENCY)$/);
    });
  });

  describe('POST /system-mode/switch', () => {
    it('should switch to DEGRADED and back to NORMAL', async () => {
      await request(app.getHttpServer())
        .post('/system-mode/switch')
        .set('X-Service-Key', serviceKey)
        .send({ toMode: 'DEGRADED', reason: 'E2E test', triggeredBy: 'MANUAL' })
        .expect(200);

      const modeRes = await request(app.getHttpServer())
        .get('/system-mode')
        .set('X-Service-Key', serviceKey);
      expect(modeRes.body.data.mode).toBe('DEGRADED');

      // Restore
      await request(app.getHttpServer())
        .post('/system-mode/switch')
        .set('X-Service-Key', serviceKey)
        .send({ toMode: 'NORMAL', reason: 'Restore after E2E', triggeredBy: 'MANUAL' });
    });
  });

  // ── Feature Flags ─────────────────────────────────────────
  describe('GET /feature-flags', () => {
    it('should return list of feature flags', async () => {
      const res = await request(app.getHttpServer())
        .get('/feature-flags')
        .set('X-Service-Key', serviceKey)
        .expect(200);

      expect(res.body.success).toBe(true);
      expect(Array.isArray(res.body.data)).toBe(true);
    });
  });

  describe('GET /feature-flags/:key/evaluate', () => {
    it('should evaluate flag for context', async () => {
      const res = await request(app.getHttpServer())
        .get('/feature-flags/trading.rfq_enabled/evaluate?userId=test-user-123')
        .set('X-Service-Key', serviceKey)
        .expect(200);

      expect(typeof res.body.data.enabled).toBe('boolean');
    });
  });
});

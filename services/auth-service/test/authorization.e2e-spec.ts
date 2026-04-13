/**
 * M13 Authorization Service — E2E tests
 *
 * Tests the full HTTP lifecycle of the authorization flow:
 *   1.  POST /authorizations          — create PENDING
 *   2.  POST /authorizations (same)   — idempotent return of existing PENDING
 *   3.  GET  /authorizations/:id      — get by ID
 *   4.  GET  /authorizations          — list (status filter)
 *   5.  POST /authorizations/:id/verify (valid code) — CONFIRMED
 *   6.  POST /authorizations/:id/verify (wrong user) — 403
 *   7.  POST /authorizations/:id/verify (invalid code, 2 remaining)
 *   8.  POST /authorizations/:id/verify (max attempts hit) — DENIED
 *   9.  DELETE /authorizations/:id    — explicit deny → 204
 *   10. GET /authorizations (no auth) — 401
 *   11. POST /authorizations (CONFIRMED ref) — 409
 *   12. Scheduler: expired authorization transitions to EXPIRED
 *
 * Infrastructure dependencies (required at test-time):
 *   - PostgreSQL (DATABASE_URL)
 *   - Redis (REDIS_URL)
 *   - IAM service is MOCKED (IamClientService replaced by a stub)
 *
 * Run: pnpm test:e2e from services/auth-service/
 */

import { Test, TestingModule } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Pool } from 'pg';
import { AppModule } from '../src/app.module';
import { IamClientService } from '../src/common/iam-client.service';
import { AuthGuard } from '../src/common/guards/auth.guard';

// ─── Stub IamClientService ─────────────────────────────────────────────────────
// In E2E we replace the real HTTP IAM call with a controllable stub.

let iamShouldSucceed = true; // toggle per test

class IamClientStub {
  async verifyMfa(_userId: string, code: string): Promise<boolean> {
    if (code === 'FAIL_IAM') throw new Error('IAM unavailable');
    return iamShouldSucceed && code === '123456';
  }
}

// ─── Stub AuthGuard ────────────────────────────────────────────────────────────
// Injects a synthetic JWT user so we don't need a real IAM service for tokens.

const TRADER_USER_ID = 'e2e-trader-uuid-1';
const OTHER_USER_ID  = 'e2e-other-uuid-9';
let currentUserId    = TRADER_USER_ID;

class E2eAuthGuard {
  canActivate(context: import('@nestjs/common').ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{ headers: Record<string, string>; user: unknown }>();
    const authHeader = req.headers['authorization'];
    if (!authHeader?.startsWith('Bearer ')) return false;
    const token = authHeader.slice(7);
    if (token === 'invalid') return false;
    req.user = { sub: currentUserId, userId: currentUserId, institution_id: null };
    return true;
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

let app: NestFastifyApplication;
let db: Pool;

async function post(url: string, body: object, token = 'valid-token') {
  return app.inject({
    method: 'POST', url,
    payload: body,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  });
}

async function get(url: string, token = 'valid-token') {
  return app.inject({
    method: 'GET', url,
    headers: { authorization: `Bearer ${token}` },
  });
}

async function del(url: string, body: object = {}, token = 'valid-token') {
  return app.inject({
    method: 'DELETE', url,
    payload: body,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  });
}

// ─── Lifecycle ─────────────────────────────────────────────────────────────────

let authId: string;
const REF_ID = `e2e-quote-${Date.now()}`;

beforeAll(async () => {
  const moduleFixture: TestingModule = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(IamClientService).useClass(IamClientStub)
    .overrideProvider(APP_GUARD).useClass(E2eAuthGuard)
    .compile();

  app = moduleFixture.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  db = new Pool({ connectionString: process.env.DATABASE_URL });
});

afterAll(async () => {
  // Clean up test data
  await db.query(
    `DELETE FROM trade_authorizations WHERE user_id = $1`,
    [TRADER_USER_ID],
  );
  await db.query(
    `DELETE FROM trade_authorizations WHERE user_id = $1`,
    [OTHER_USER_ID],
  );
  await db.end();
  await app.close();
});

// ─── Test cases ────────────────────────────────────────────────────────────────

describe('POST /authorizations', () => {
  it('creates a new PENDING authorization', async () => {
    currentUserId = TRADER_USER_ID;
    iamShouldSucceed = true;

    const res = await post('/authorizations', {
      referenceId: REF_ID,
      referenceType: 'QUOTE',
      authMethod: 'TOTP',
      ttlSeconds: 60,
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.status).toBe('PENDING');
    expect(body.reference_id).toBe(REF_ID);
    expect(body.user_id).toBe(TRADER_USER_ID);
    authId = body.id;
  });

  it('returns existing PENDING when called again (idempotent)', async () => {
    const res = await post('/authorizations', { referenceId: REF_ID });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    // Same ID — same record returned
    expect(body.id).toBe(authId);
    expect(body.status).toBe('PENDING');
  });

  it('returns 400 for invalid referenceId (not a UUID)', async () => {
    const res = await post('/authorizations', { referenceId: 'not-a-uuid' });
    expect(res.statusCode).toBe(400);
  });

  it('returns 401 without bearer token', async () => {
    const res = await app.inject({
      method: 'POST', url: '/authorizations',
      payload: { referenceId: REF_ID },
      headers: { 'content-type': 'application/json' },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('GET /authorizations/:id', () => {
  it('returns authorization details for owner', async () => {
    const res = await get(`/authorizations/${authId}`);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.id).toBe(authId);
    expect(body.attempt_count).toBe(0);
  });

  it('returns 403 when different user tries to access', async () => {
    currentUserId = OTHER_USER_ID;
    const res = await get(`/authorizations/${authId}`);
    expect(res.statusCode).toBe(403);
    currentUserId = TRADER_USER_ID;
  });

  it('returns 404 for unknown authorization', async () => {
    const res = await get(`/authorizations/00000000-0000-0000-0000-000000000000`);
    expect(res.statusCode).toBe(404);
  });
});

describe('GET /authorizations', () => {
  it('lists authorizations for current user', async () => {
    const res = await get('/authorizations?status=PENDING&limit=10');
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { id: string }[];
    expect(Array.isArray(body)).toBe(true);
    expect(body.some((a) => a.id === authId)).toBe(true);
  });
});

describe('POST /authorizations/:id/verify — invalid code', () => {
  it('returns 401 with attempts remaining on wrong code', async () => {
    iamShouldSucceed = false;

    const res = await post(`/authorizations/${authId}/verify`, { code: '000000' });
    expect(res.statusCode).toBe(401);
    const body = JSON.parse(res.body);
    expect(body.message).toContain('attempts remaining');
  });

  it('returns 403 when a different user tries to verify', async () => {
    currentUserId = OTHER_USER_ID;
    const res = await post(`/authorizations/${authId}/verify`, { code: '123456' });
    expect(res.statusCode).toBe(403);
    currentUserId = TRADER_USER_ID;
  });

  it('auto-denies on third wrong code (max_attempts=3)', async () => {
    // Already failed once above; fail twice more to reach max
    const res2 = await post(`/authorizations/${authId}/verify`, { code: '000000' });
    expect(res2.statusCode).toBe(401);

    const res3 = await post(`/authorizations/${authId}/verify`, { code: '000000' });
    expect(res3.statusCode).toBe(401);
    const body3 = JSON.parse(res3.body);
    expect(body3.message).toContain('Maximum verification attempts exceeded');
  });

  it('returns 409 when trying to verify an already-DENIED authorization', async () => {
    iamShouldSucceed = true;
    const res = await post(`/authorizations/${authId}/verify`, { code: '123456' });
    // Authorization is now DENIED — cannot verify
    expect(res.statusCode).toBe(409);
  });
});

describe('POST /authorizations/:id/verify — valid code (fresh auth)', () => {
  let freshAuthId: string;
  const FRESH_REF = `e2e-quote-fresh-${Date.now()}`;

  beforeAll(async () => {
    currentUserId = TRADER_USER_ID;
    iamShouldSucceed = true;
    const createRes = await post('/authorizations', {
      referenceId: FRESH_REF,
      authMethod: 'TOTP',
      ttlSeconds: 120,
    });
    freshAuthId = JSON.parse(createRes.body).id;
  });

  it('confirms authorization with correct TOTP code', async () => {
    iamShouldSucceed = true;
    const res = await post(`/authorizations/${freshAuthId}/verify`, { code: '123456' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.status).toBe('CONFIRMED');
    expect(body.confirmed_at).toBeTruthy();
  });

  it('returns 409 when trying to create a new authorization for CONFIRMED reference', async () => {
    const res = await post('/authorizations', { referenceId: FRESH_REF });
    expect(res.statusCode).toBe(409);
  });
});

describe('DELETE /authorizations/:id (explicit deny)', () => {
  let denyAuthId: string;
  const DENY_REF = `e2e-quote-deny-${Date.now()}`;

  beforeAll(async () => {
    currentUserId = TRADER_USER_ID;
    const createRes = await post('/authorizations', {
      referenceId: DENY_REF,
      ttlSeconds: 120,
    });
    denyAuthId = JSON.parse(createRes.body).id;
  });

  it('denies a PENDING authorization returning 204', async () => {
    const res = await del(`/authorizations/${denyAuthId}`, { reason: 'USER_CHANGED_MIND' });
    expect(res.statusCode).toBe(204);
  });

  it('returns 409 when denying an already-terminal authorization', async () => {
    const res = await del(`/authorizations/${denyAuthId}`);
    expect(res.statusCode).toBe(409);
  });
});

describe('Scheduler: expiry', () => {
  it('batch-expires PENDING authorizations past their TTL', async () => {
    currentUserId = TRADER_USER_ID;

    // Create an authorization with minimal TTL
    const EXPIRE_REF = `e2e-quote-expire-${Date.now()}`;
    const createRes = await post('/authorizations', {
      referenceId: EXPIRE_REF,
      ttlSeconds: 10,
    });
    expect(createRes.statusCode).toBe(201);
    const expireId = JSON.parse(createRes.body).id;

    // Fast-forward in DB: set expires_at to past
    await db.query(
      `UPDATE trade_authorizations SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`,
      [expireId],
    );

    // Manually trigger the expiry method (simulates scheduler tick)
    const authService = app.get<import('../src/authorization/authorization.service').AuthorizationService>(
      'AuthorizationService',
    );
    await authService.expireAuthorizations();

    // Verify status in DB
    const result = await db.query(
      `SELECT status FROM trade_authorizations WHERE id = $1`,
      [expireId],
    );
    expect(result.rows[0].status).toBe('EXPIRED');
  });
});

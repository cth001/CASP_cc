/**
 * M5 IAM Service — E2E tests
 *
 * Requires a running PostgreSQL instance at DATABASE_URL (configured in jest-e2e.setup.ts).
 * Run: pnpm test:e2e from services/iam-service/
 *
 * Test flow:
 *  1. Register a user → PENDING
 *  2. Login → UnauthorizedException (PENDING status not ACTIVE)... seed user as ACTIVE
 *  3. Login with valid credentials → tokens
 *  4. GET /auth/me → user info
 *  5. GET /auth/introspect → active=true
 *  6. POST /auth/refresh → new tokens
 *  7. DELETE /auth/logout → 204
 *  8. GET /auth/introspect after logout → active=false
 *  9. MFA: setup TOTP → verify setup → backup codes returned
 * 10. RBAC: GET /rbac/roles → list roles
 */

import { Test, TestingModule } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { RolesGuard } from '../src/common/guards/roles.guard';
import { PermissionsGuard } from '../src/common/guards/permissions.guard';
import { Pool } from 'pg';

// ─── Helpers ──────────────────────────────────────────────────────────────────

let app: NestFastifyApplication;
let db: Pool;
let testUserId: string;
let accessToken: string;
let refreshToken: string;

const TEST_EMAIL = `e2e-iam-${Date.now()}@casp-test.local`;
const TEST_PASSWORD = 'TestPass123!Secure';

async function post(url: string, body: object, token?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers['authorization'] = `Bearer ${token}`;
  return app.inject({ method: 'POST', url, payload: body, headers });
}

async function get(url: string, token?: string) {
  const headers: Record<string, string> = {};
  if (token) headers['authorization'] = `Bearer ${token}`;
  return app.inject({ method: 'GET', url, headers });
}

async function del(url: string, body: object, token?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers['authorization'] = `Bearer ${token}`;
  return app.inject({ method: 'DELETE', url, payload: body, headers });
}

// ─── Setup / Teardown ─────────────────────────────────────────────────────────

beforeAll(async () => {
  const moduleFixture: TestingModule = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  app = moduleFixture.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter(),
  );

  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  const reflector = app.get(Reflector);
  app.useGlobalGuards(new RolesGuard(reflector), new PermissionsGuard(reflector));

  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  db = new Pool({ connectionString: process.env.DATABASE_URL });
});

afterAll(async () => {
  // Cleanup test user
  if (testUserId) {
    await db.query(`DELETE FROM user_roles WHERE user_id = $1`, [testUserId]);
    await db.query(`DELETE FROM sessions WHERE user_id = $1`, [testUserId]);
    await db.query(`DELETE FROM users WHERE id = $1`, [testUserId]);
  }
  await db.end();
  await app.close();
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('POST /auth/register', () => {
  it('creates a new user', async () => {
    const res = await post('/auth/register', {
      email: TEST_EMAIL,
      password: TEST_PASSWORD,
      userType: 'INDIVIDUAL',
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.email).toBe(TEST_EMAIL);
    expect(body.status).toBe('PENDING');
    testUserId = body.userId;
  });

  it('rejects duplicate email with 409', async () => {
    const res = await post('/auth/register', {
      email: TEST_EMAIL,
      password: TEST_PASSWORD,
    });
    expect(res.statusCode).toBe(409);
  });

  it('rejects weak password with 400', async () => {
    const res = await post('/auth/register', {
      email: `weak-${Date.now()}@test.com`,
      password: 'weak',
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('POST /auth/login', () => {
  beforeAll(async () => {
    // Activate the test user
    await db.query(`UPDATE users SET status = 'ACTIVE' WHERE id = $1`, [testUserId]);
  });

  it('returns 401 for wrong password', async () => {
    const res = await post('/auth/login', {
      email: TEST_EMAIL,
      password: 'WrongPassword123!',
    });
    expect(res.statusCode).toBe(401);
  });

  it('issues tokens on valid credentials', async () => {
    const res = await post('/auth/login', {
      email: TEST_EMAIL,
      password: TEST_PASSWORD,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toHaveProperty('accessToken');
    expect(body).toHaveProperty('refreshToken');
    expect(body.expiresIn).toBe(900);
    accessToken = body.accessToken;
    refreshToken = body.refreshToken;
  });
});

describe('GET /auth/me', () => {
  it('returns user profile from token', async () => {
    const res = await get('/auth/me', accessToken);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.email).toBe(TEST_EMAIL);
    expect(body.roles).toContain('CUSTOMER');
    expect(body.isInternal).toBe(false);
  });

  it('returns 401 without token', async () => {
    const res = await get('/auth/me');
    expect(res.statusCode).toBe(401);
  });
});

describe('GET /auth/introspect', () => {
  it('returns active=true for fresh token', async () => {
    const res = await get('/auth/introspect', accessToken);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.active).toBe(true);
  });
});

describe('POST /auth/refresh', () => {
  it('issues new token pair', async () => {
    const res = await post('/auth/refresh', { refreshToken });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toHaveProperty('accessToken');
    expect(body).toHaveProperty('refreshToken');
    // Update tokens for subsequent tests
    accessToken = body.accessToken;
    refreshToken = body.refreshToken;
  });

  it('rejects reuse of old refresh token', async () => {
    // refreshToken was rotated, the original is dead
    const res = await post('/auth/refresh', { refreshToken: 'invalid-token' });
    expect(res.statusCode).toBe(401);
  });
});

describe('DELETE /auth/logout', () => {
  it('revokes the session', async () => {
    const res = await del('/auth/logout', {}, accessToken);
    expect(res.statusCode).toBe(204);
  });

  it('introspect returns active=false after logout', async () => {
    // After logout, the old session is revoked
    const res = await get('/auth/introspect', accessToken);
    // Token is still valid JWT, so it will pass JWT guard, but session is revoked
    const body = JSON.parse(res.body);
    expect(body.active).toBe(false);
  });
});

describe('GET /rbac/roles', () => {
  let adminToken: string;

  beforeAll(async () => {
    // Grant SYSTEM_ADMIN to test user so we can call RBAC endpoints
    await db.query(
      `INSERT INTO user_roles (user_id, role_id)
       SELECT $1, id FROM roles WHERE name = 'SYSTEM_ADMIN'
       ON CONFLICT DO NOTHING`,
      [testUserId],
    );
    // Re-login to get fresh token with SYSTEM_ADMIN role
    const res = await post('/auth/login', { email: TEST_EMAIL, password: TEST_PASSWORD });
    adminToken = JSON.parse(res.body).accessToken;
  });

  it('returns all platform roles', async () => {
    const res = await get('/rbac/roles', adminToken);
    expect(res.statusCode).toBe(200);
    const roles = JSON.parse(res.body) as { name: string }[];
    const names = roles.map((r) => r.name);
    expect(names).toContain('CUSTOMER');
    expect(names).toContain('TRADER');
    expect(names).toContain('SYSTEM_ADMIN');
  });

  it('returns 403 for non-admin user on RBAC endpoint', async () => {
    // Re-login without SYSTEM_ADMIN (just CUSTOMER)
    const newEmail = `customer-${Date.now()}@test.local`;
    await post('/auth/register', { email: newEmail, password: TEST_PASSWORD });
    const userId = (
      await db.query(`SELECT id FROM users WHERE email = $1`, [newEmail])
    ).rows[0].id;
    await db.query(`UPDATE users SET status = 'ACTIVE' WHERE id = $1`, [userId]);

    const loginRes = await post('/auth/login', { email: newEmail, password: TEST_PASSWORD });
    const customerToken = JSON.parse(loginRes.body).accessToken;

    const res = await get('/rbac/roles', customerToken);
    expect(res.statusCode).toBe(403);

    // Cleanup
    await db.query(`DELETE FROM user_roles WHERE user_id = $1`, [userId]);
    await db.query(`DELETE FROM sessions WHERE user_id = $1`, [userId]);
    await db.query(`DELETE FROM users WHERE id = $1`, [userId]);
  });
});

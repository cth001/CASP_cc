import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { ConflictException, UnauthorizedException, ForbiddenException } from '@nestjs/common';
import { AuthService } from '../auth.service';

// ─── Mock helpers ─────────────────────────────────────────────────────────────

const mockQuery = jest.fn();
const mockRedisSetex = jest.fn().mockResolvedValue('OK');
const mockRedisGet = jest.fn();
const mockRedisDel = jest.fn();
const mockKafkaSend = jest.fn().mockResolvedValue(undefined);
const mockJwtSign = jest.fn().mockReturnValue('mock.jwt.token');

const mockDb = { query: mockQuery } as never;
const mockRedis = { setex: mockRedisSetex, get: mockRedisGet, del: mockRedisDel } as never;
const mockKafka = { send: mockKafkaSend } as never;
const mockJwtService = { sign: mockJwtSign } as never;

// ─── Test data ────────────────────────────────────────────────────────────────

const TEST_USER = {
  id: 'user-uuid-1',
  email: 'alice@example.com',
  phone: null,
  password_hash: '$2b$12$placeholder', // will be mocked
  status: 'ACTIVE',
  user_type: 'INDIVIDUAL',
  institution_id: null,
  mfa_enabled: false,
  mfa_enforced: false,
  can_trade: true,
  can_withdraw: false,
  can_onramp: false,
  failed_login_count: 0,
  locked_until: null,
};

const TEST_ROLES = [{ name: 'CUSTOMER', is_internal: false }];
const TEST_PERMISSIONS = [{ code: 'orders:read' }];

// ─── Spec ─────────────────────────────────────────────────────────────────────

describe('AuthService', () => {
  let service: AuthService;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: 'DATABASE_POOL', useValue: mockDb },
        { provide: 'REDIS_CLIENT', useValue: mockRedis },
        { provide: 'KAFKA_PRODUCER', useValue: mockKafka },
        { provide: JwtService, useValue: mockJwtService },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  // ── register ───────────────────────────────────────────────────────────────

  describe('register', () => {
    it('creates a new user and assigns CUSTOMER role', async () => {
      mockQuery
        .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // email uniqueness check
        .mockResolvedValueOnce({
          rows: [{ id: 'user-uuid-1', email: 'alice@example.com', status: 'PENDING', user_type: 'INDIVIDUAL' }],
        }) // INSERT user
        .mockResolvedValueOnce({ rowCount: 1, rows: [] }); // assign CUSTOMER role

      const result = await service.register(
        { email: 'alice@example.com', password: 'SecurePass1!' },
        '127.0.0.1',
      );

      expect(result.email).toBe('alice@example.com');
      expect(result.status).toBe('PENDING');
      expect(mockKafkaSend).toHaveBeenCalledTimes(1);
    });

    it('throws ConflictException if email already registered', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'existing' }] });

      await expect(
        service.register({ email: 'alice@example.com', password: 'SecurePass1!' }, '127.0.0.1'),
      ).rejects.toThrow(ConflictException);
    });
  });

  // ── login ──────────────────────────────────────────────────────────────────

  describe('login', () => {
    beforeEach(() => {
      // findActiveUser, getUserRoles, getUserPermissions, getInstitutionMember
      // reset failure count, insert session, update last_login
      mockQuery
        .mockResolvedValueOnce({ rows: [TEST_USER], rowCount: 1 }) // findActiveUser
        .mockResolvedValueOnce({ rowCount: 1, rows: [] }) // reset failure count
        .mockResolvedValueOnce({ rows: TEST_ROLES })       // getUserRoles
        .mockResolvedValueOnce({ rows: TEST_PERMISSIONS }) // getUserPermissions
        .mockResolvedValueOnce({ rows: [] })               // getInstitutionMember
        .mockResolvedValueOnce({ rowCount: 1, rows: [] }) // INSERT session
        .mockResolvedValueOnce({ rowCount: 1, rows: [] }); // UPDATE last_login
    });

    it('returns tokens on valid credentials (no MFA)', async () => {
      // Bypass bcrypt by spying on compare
      const bcrypt = await import('bcrypt');
      jest.spyOn(bcrypt, 'compare').mockResolvedValueOnce(true as never);

      const result = await service.login(
        { email: 'alice@example.com', password: 'SecurePass1!' },
        '127.0.0.1',
      );

      expect(result).toHaveProperty('accessToken', 'mock.jwt.token');
      expect(result).toHaveProperty('refreshToken');
      expect(mockRedisSetex).toHaveBeenCalled(); // refresh token stored
    });

    it('throws UnauthorizedException on wrong password', async () => {
      const bcrypt = await import('bcrypt');
      jest.spyOn(bcrypt, 'compare').mockResolvedValueOnce(false as never);

      // handleFailedLogin: UPDATE users
      mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [] });

      await expect(
        service.login({ email: 'alice@example.com', password: 'WrongPass!' }, '127.0.0.1'),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('throws UnauthorizedException when user not found', async () => {
      mockQuery.mockReset();
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 }); // findActiveUser → not found

      await expect(
        service.login({ email: 'nobody@example.com', password: 'Pass1!' }, '127.0.0.1'),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('throws ForbiddenException when account is locked', async () => {
      const lockedUser = {
        ...TEST_USER,
        locked_until: new Date(Date.now() + 60_000).toISOString(), // locked for 1 min
      };
      mockQuery.mockReset();
      mockQuery.mockResolvedValueOnce({ rows: [lockedUser], rowCount: 1 });

      await expect(
        service.login({ email: 'alice@example.com', password: 'SecurePass1!' }, '127.0.0.1'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('returns MFA challenge when MFA enabled but no code provided', async () => {
      const mfaUser = { ...TEST_USER, mfa_enabled: true };
      mockQuery.mockReset();
      mockQuery
        .mockResolvedValueOnce({ rows: [mfaUser], rowCount: 1 }) // findActiveUser
        .mockResolvedValueOnce({ rowCount: 1, rows: [] }); // reset failure count

      const bcrypt = await import('bcrypt');
      jest.spyOn(bcrypt, 'compare').mockResolvedValueOnce(true as never);

      const result = await service.login(
        { email: 'alice@example.com', password: 'SecurePass1!' },
        '127.0.0.1',
      ) as { requiresMfa: boolean; challengeToken: string };

      expect(result.requiresMfa).toBe(true);
      expect(result.challengeToken).toBeDefined();
    });

    it('throws ForbiddenException when internal user has no MFA configured', async () => {
      const internalUser = { ...TEST_USER, mfa_enforced: true, mfa_enabled: false };
      mockQuery.mockReset();
      mockQuery
        .mockResolvedValueOnce({ rows: [internalUser], rowCount: 1 })
        .mockResolvedValueOnce({ rowCount: 1, rows: [] }); // reset failure

      const bcrypt = await import('bcrypt');
      jest.spyOn(bcrypt, 'compare').mockResolvedValueOnce(true as never);

      await expect(
        service.login({ email: 'alice@example.com', password: 'SecurePass1!' }, '127.0.0.1'),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  // ── refresh ────────────────────────────────────────────────────────────────

  describe('refresh', () => {
    it('issues new token pair and rotates refresh token', async () => {
      mockRedisGet.mockResolvedValueOnce(
        JSON.stringify({ userId: 'user-uuid-1', jti: 'old-jti' }),
      );
      mockRedisDel.mockResolvedValueOnce(1);

      mockQuery
        .mockResolvedValueOnce({ rowCount: 1, rows: [] }) // revoke old session
        .mockResolvedValueOnce({ rows: [TEST_USER], rowCount: 1 }) // findUserById
        .mockResolvedValueOnce({ rows: TEST_ROLES }) // getUserRoles
        .mockResolvedValueOnce({ rows: TEST_PERMISSIONS }) // getUserPermissions
        .mockResolvedValueOnce({ rows: [] }) // getInstitutionMember
        .mockResolvedValueOnce({ rowCount: 1, rows: [] }); // INSERT new session

      const result = await service.refresh('valid-refresh-token', '127.0.0.1');

      expect(result).toHaveProperty('accessToken', 'mock.jwt.token');
      expect(result).toHaveProperty('refreshToken');
      expect(mockRedisDel).toHaveBeenCalledWith('refresh:valid-refresh-token');
    });

    it('throws UnauthorizedException for expired/missing refresh token', async () => {
      mockRedisGet.mockResolvedValueOnce(null);

      await expect(service.refresh('dead-token', '127.0.0.1')).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });

  // ── logout ─────────────────────────────────────────────────────────────────

  describe('logout', () => {
    it('revokes current session', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 1 });

      await service.logout('user-uuid-1', 'some-jti', false);

      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(mockQuery.mock.calls[0][0]).toContain('UPDATE sessions SET revoked_at');
    });

    it('revokes all sessions when allDevices=true', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 3 });

      await service.logout('user-uuid-1', 'some-jti', true);

      expect(mockQuery.mock.calls[0][0]).toContain('user_id = $1');
    });
  });

  // ── introspect ─────────────────────────────────────────────────────────────

  describe('introspect', () => {
    it('returns active=true for valid session', async () => {
      mockQuery.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ revoked_at: null, expires_at: new Date(Date.now() + 60_000).toISOString() }],
      });

      const result = await service.introspect('some-jti');
      expect(result.active).toBe(true);
    });

    it('returns active=false for revoked session', async () => {
      mockQuery.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ revoked_at: new Date().toISOString(), expires_at: new Date().toISOString() }],
      });

      const result = await service.introspect('some-jti');
      expect(result.active).toBe(false);
    });

    it('returns active=false for unknown jti', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] });

      const result = await service.introspect('unknown-jti');
      expect(result.active).toBe(false);
    });
  });
});

import { Test, TestingModule } from '@nestjs/testing';
import {
  NotFoundException, ConflictException, ForbiddenException,
  BadRequestException, UnauthorizedException, ServiceUnavailableException,
} from '@nestjs/common';
import { AuthorizationService } from '../authorization.service';
import { IamClientService } from '../../common/iam-client.service';
import { KafkaProducerService } from '../../kafka/kafka-producer.service';

// ─── Mock helpers ─────────────────────────────────────────────────────────────

const mockQuery    = jest.fn();
const mockZadd     = jest.fn().mockResolvedValue(1);
const mockZrem     = jest.fn().mockResolvedValue(1);
const mockZrange   = jest.fn().mockResolvedValue([]);
const mockVerifyMfa  = jest.fn();
const mockPublishConfirmed = jest.fn().mockResolvedValue(undefined);
const mockPublishDenied    = jest.fn().mockResolvedValue(undefined);
const mockPublishExpired   = jest.fn().mockResolvedValue(undefined);

const mockDb    = { query: mockQuery } as never;
const mockRedis = { zadd: mockZadd, zrem: mockZrem, zrangebyscore: mockZrange } as never;
const mockIam   = { verifyMfa: mockVerifyMfa } as never;
const mockKafka = {
  publishAuthorizationConfirmed: mockPublishConfirmed,
  publishAuthorizationDenied:    mockPublishDenied,
  publishAuthorizationExpired:   mockPublishExpired,
} as never;

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const USER_ID      = 'user-uuid-1';
const INST_ID      = 'inst-uuid-1';
const REF_ID       = 'quote-uuid-1';
const AUTH_ID      = 'auth-uuid-1';
const FUTURE       = new Date(Date.now() + 300_000).toISOString(); // +5 min
const PAST         = new Date(Date.now() - 60_000).toISOString();  // -1 min

function makeAuth(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id:             AUTH_ID,
    reference_id:   REF_ID,
    reference_type: 'QUOTE',
    user_id:        USER_ID,
    institution_id: INST_ID,
    status:         'PENDING',
    auth_method:    'TOTP',
    attempt_count:  0,
    max_attempts:   3,
    expires_at:     FUTURE,
    confirmed_at:   null,
    denied_at:      null,
    expired_at:     null,
    denial_reason:  null,
    created_at:     new Date().toISOString(),
    updated_at:     new Date().toISOString(),
    ...overrides,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('AuthorizationService', () => {
  let service: AuthorizationService;

  beforeEach(async () => {
    jest.clearAllMocks();
    process.env.AUTH_TTL_SECONDS = '300';

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthorizationService,
        { provide: 'DATABASE_POOL',   useValue: mockDb    },
        { provide: 'REDIS_CLIENT',    useValue: mockRedis },
        { provide: IamClientService,  useValue: mockIam   },
        { provide: KafkaProducerService, useValue: mockKafka },
      ],
    }).compile();

    service = module.get<AuthorizationService>(AuthorizationService);
  });

  // ── createAuthorization ────────────────────────────────────────────────────

  describe('createAuthorization', () => {
    it('creates a new PENDING authorization', async () => {
      const auth = makeAuth();
      mockQuery
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })        // no existing
        .mockResolvedValueOnce({ rowCount: 1, rows: [auth] });   // INSERT

      const result = await service.createAuthorization(
        { referenceId: REF_ID, referenceType: 'QUOTE', authMethod: 'TOTP' },
        USER_ID, INST_ID,
      );

      expect(result.id).toBe(AUTH_ID);
      expect(result.status).toBe('PENDING');
      expect(mockZadd).toHaveBeenCalledWith('auth:expiry', expect.any(Number), AUTH_ID);
    });

    it('returns existing PENDING without inserting (idempotent)', async () => {
      const existing = makeAuth({ status: 'PENDING' });
      mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [existing] });

      const result = await service.createAuthorization(
        { referenceId: REF_ID }, USER_ID,
      );

      expect(result.id).toBe(AUTH_ID);
      // Only the SELECT was called — no INSERT
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(mockZadd).not.toHaveBeenCalled();
    });

    it('throws ConflictException when reference already CONFIRMED', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [makeAuth({ status: 'CONFIRMED' })] });

      await expect(
        service.createAuthorization({ referenceId: REF_ID }, USER_ID),
      ).rejects.toThrow(ConflictException);
    });

    it('continues if Redis zadd fails (non-blocking)', async () => {
      const auth = makeAuth();
      mockQuery
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [auth] });
      mockZadd.mockRejectedValueOnce(new Error('Redis connection refused'));

      // Should NOT throw; zadd failure is logged and swallowed
      const result = await service.createAuthorization({ referenceId: REF_ID }, USER_ID);
      expect(result.id).toBe(AUTH_ID);
    });
  });

  // ── verifyAuthorization ────────────────────────────────────────────────────

  describe('verifyAuthorization', () => {
    it('confirms authorization when TOTP code is valid', async () => {
      const pendingAuth = makeAuth();
      const confirmedAuth = makeAuth({ status: 'CONFIRMED', confirmed_at: new Date().toISOString() });

      mockQuery
        .mockResolvedValueOnce({ rowCount: 1, rows: [pendingAuth] })   // findAndValidate
        .mockResolvedValueOnce({ rowCount: 1, rows: [confirmedAuth] }); // UPDATE CONFIRMED

      mockVerifyMfa.mockResolvedValueOnce(true);

      const result = await service.verifyAuthorization(AUTH_ID, { code: '123456' }, USER_ID);

      expect(result.status).toBe('CONFIRMED');
      expect(mockPublishConfirmed).toHaveBeenCalledWith(
        AUTH_ID, REF_ID, 'QUOTE', USER_ID, INST_ID,
      );
      expect(mockZrem).toHaveBeenCalledWith('auth:expiry', AUTH_ID);
    });

    it('throws ForbiddenException when user_id does not match', async () => {
      mockQuery.mockResolvedValueOnce({
        rowCount: 1,
        rows: [makeAuth({ user_id: 'other-user' })],
      });

      await expect(
        service.verifyAuthorization(AUTH_ID, { code: '123456' }, USER_ID),
      ).rejects.toThrow(ForbiddenException);
    });

    it('throws ConflictException when authorization is not PENDING', async () => {
      mockQuery.mockResolvedValueOnce({
        rowCount: 1,
        rows: [makeAuth({ status: 'CONFIRMED' })],
      });

      await expect(
        service.verifyAuthorization(AUTH_ID, { code: '123456' }, USER_ID),
      ).rejects.toThrow(ConflictException);
    });

    it('throws BadRequestException when authorization has expired', async () => {
      mockQuery.mockResolvedValueOnce({
        rowCount: 1,
        rows: [makeAuth({ expires_at: PAST })],
      });

      await expect(
        service.verifyAuthorization(AUTH_ID, { code: '123456' }, USER_ID),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws UnauthorizedException with attempts remaining on wrong code (first attempt)', async () => {
      const pendingAuth = makeAuth({ attempt_count: 0, max_attempts: 3 });
      mockQuery
        .mockResolvedValueOnce({ rowCount: 1, rows: [pendingAuth] })  // find
        .mockResolvedValueOnce({ rowCount: 1, rows: [] });             // UPDATE attempt_count

      mockVerifyMfa.mockResolvedValueOnce(false);

      await expect(
        service.verifyAuthorization(AUTH_ID, { code: '000000' }, USER_ID),
      ).rejects.toThrow(UnauthorizedException);

      // Verify the error message mentions remaining attempts
      try {
        await service.verifyAuthorization(AUTH_ID, { code: '000000' }, USER_ID);
      } catch (err) {
        expect((err as Error).message).toContain('2 attempts remaining');
      }
    });

    it('auto-denies and publishes DENIED when max attempts reached', async () => {
      const pendingAuth = makeAuth({ attempt_count: 2, max_attempts: 3 }); // one more fail = DENIED
      mockQuery
        .mockResolvedValueOnce({ rowCount: 1, rows: [pendingAuth] })  // find
        .mockResolvedValueOnce({ rowCount: 1, rows: [] });             // UPDATE DENIED

      mockVerifyMfa.mockResolvedValueOnce(false);

      await expect(
        service.verifyAuthorization(AUTH_ID, { code: '000000' }, USER_ID),
      ).rejects.toThrow(UnauthorizedException);

      expect(mockPublishDenied).toHaveBeenCalledWith(
        AUTH_ID, REF_ID, 'QUOTE', USER_ID, INST_ID, 'MAX_ATTEMPTS_EXCEEDED',
      );
    });

    it('throws ServiceUnavailableException when IAM is unreachable', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [makeAuth()] });
      mockVerifyMfa.mockRejectedValueOnce(
        new ServiceUnavailableException('IAM service temporarily unavailable'),
      );

      await expect(
        service.verifyAuthorization(AUTH_ID, { code: '123456' }, USER_ID),
      ).rejects.toThrow(ServiceUnavailableException);

      // Kafka must NOT be called — no spurious CONFIRMED on IAM error
      expect(mockPublishConfirmed).not.toHaveBeenCalled();
    });
  });

  // ── denyAuthorization ─────────────────────────────────────────────────────

  describe('denyAuthorization', () => {
    it('denies a PENDING authorization and publishes Kafka event', async () => {
      mockQuery
        .mockResolvedValueOnce({ rowCount: 1, rows: [makeAuth()] })   // find
        .mockResolvedValueOnce({ rowCount: 1, rows: [] });              // UPDATE DENIED

      await service.denyAuthorization(AUTH_ID, USER_ID, { reason: 'USER_DENIED' });

      expect(mockPublishDenied).toHaveBeenCalledWith(
        AUTH_ID, REF_ID, 'QUOTE', USER_ID, INST_ID, 'USER_DENIED',
      );
      expect(mockZrem).toHaveBeenCalledWith('auth:expiry', AUTH_ID);
    });

    it('throws ConflictException when authorization is already terminal', async () => {
      mockQuery.mockResolvedValueOnce({
        rowCount: 1,
        rows: [makeAuth({ status: 'EXPIRED' })],
      });

      await expect(
        service.denyAuthorization(AUTH_ID, USER_ID),
      ).rejects.toThrow(ConflictException);
    });
  });

  // ── getAuthorization ──────────────────────────────────────────────────────

  describe('getAuthorization', () => {
    it('returns the authorization for its owner', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [makeAuth()] });

      const result = await service.getAuthorization(AUTH_ID, USER_ID);
      expect(result.id).toBe(AUTH_ID);
    });

    it('throws NotFoundException for unknown ID', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] });

      await expect(
        service.getAuthorization('unknown-id', USER_ID),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException for another user', async () => {
      mockQuery.mockResolvedValueOnce({
        rowCount: 1,
        rows: [makeAuth({ user_id: 'different-user' })],
      });

      await expect(
        service.getAuthorization(AUTH_ID, USER_ID),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  // ── expireAuthorizations ──────────────────────────────────────────────────

  describe('expireAuthorizations', () => {
    it('expires PENDING authorizations from Redis sorted set', async () => {
      const expired1 = makeAuth({ id: 'auth-a', status: 'EXPIRED', expired_at: new Date().toISOString() });
      const expired2 = makeAuth({ id: 'auth-b', status: 'EXPIRED', expired_at: new Date().toISOString() });

      mockZrange.mockResolvedValueOnce(['auth-a', 'auth-b']);
      mockQuery.mockResolvedValueOnce({ rows: [expired1, expired2] }); // UPDATE RETURNING

      await service.expireAuthorizations();

      expect(mockZrem).toHaveBeenCalledWith('auth:expiry', 'auth-a', 'auth-b');
      expect(mockPublishExpired).toHaveBeenCalledTimes(2);
    });

    it('is a no-op when no authorizations are due', async () => {
      mockZrange.mockResolvedValueOnce([]);

      await service.expireAuthorizations();

      expect(mockQuery).not.toHaveBeenCalled();
      expect(mockPublishExpired).not.toHaveBeenCalled();
    });

    it('falls back to DB scan when Redis is unavailable', async () => {
      const fallbackAuth = makeAuth({ id: 'auth-c', status: 'EXPIRED', expired_at: new Date().toISOString() });

      mockZrange.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      mockQuery
        .mockResolvedValueOnce({ rows: [{ id: 'auth-c' }] })         // DB fallback SELECT
        .mockResolvedValueOnce({ rows: [fallbackAuth] });              // UPDATE RETURNING

      await service.expireAuthorizations();

      expect(mockPublishExpired).toHaveBeenCalledTimes(1);
    });
  });
});

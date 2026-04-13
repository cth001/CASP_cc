import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import * as crypto from 'crypto';
import { ApiKeyService } from '../api-key.service';

const mockQuery = jest.fn();
const mockDb = { query: mockQuery } as never;

describe('ApiKeyService', () => {
  let service: ApiKeyService;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ApiKeyService,
        { provide: 'DATABASE_POOL', useValue: mockDb },
      ],
    }).compile();

    service = module.get<ApiKeyService>(ApiKeyService);
  });

  // ── create ─────────────────────────────────────────────────────────────────

  describe('create', () => {
    it('returns raw key on creation and stores only the hash', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [{
          id: 'key-uuid-1',
          service_name: 'oms-service',
          key_prefix: 'casp_abc',
          scopes: ['config:read'],
          expires_at: null,
          last_used_at: null,
          created_at: '2026-04-07',
          revoked_at: null,
        }],
      });

      const result = await service.create(
        { serviceName: 'oms-service', scopes: ['config:read'] },
        'admin-uuid',
      );

      expect(result.key).toMatch(/^casp_[a-f0-9]{40}$/);
      expect(result.record.service_name).toBe('oms-service');

      // Verify the stored hash is SHA-256 of the raw key
      const [, hash] = mockQuery.mock.calls[0][1] as string[];
      const expectedHash = crypto.createHash('sha256').update(result.key).digest('hex');
      expect(hash).toBe(expectedHash);
    });
  });

  // ── validate ───────────────────────────────────────────────────────────────

  describe('validate', () => {
    it('validates a correct API key using timing-safe comparison', async () => {
      const rawKey = `casp_${'a'.repeat(40)}`;
      const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');

      mockQuery.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{
          id: 'key-1',
          service_name: 'oms-service',
          key_prefix: rawKey.slice(0, 8),
          key_hash: keyHash,
          scopes: ['config:read'],
          expires_at: null,
          last_used_at: null,
          created_at: '2026-01-01',
          revoked_at: null,
        }],
      }).mockResolvedValueOnce({ rowCount: 1 }); // update last_used_at

      const result = await service.validate(rawKey);
      expect(result.service_name).toBe('oms-service');
    });

    it('throws UnauthorizedException for wrong key', async () => {
      const badKey = `casp_${'b'.repeat(40)}`;
      const correctHash = crypto.createHash('sha256').update(`casp_${'a'.repeat(40)}`).digest('hex');

      mockQuery.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{
          id: 'key-1',
          service_name: 'oms-service',
          key_prefix: badKey.slice(0, 8),
          key_hash: correctHash, // different hash
          scopes: [],
          expires_at: null,
          last_used_at: null,
          created_at: '2026-01-01',
          revoked_at: null,
        }],
      });

      await expect(service.validate(badKey)).rejects.toThrow(UnauthorizedException);
    });

    it('throws UnauthorizedException for expired key', async () => {
      const rawKey = `casp_${'c'.repeat(40)}`;
      const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');

      mockQuery.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{
          id: 'key-2',
          service_name: 'some-service',
          key_prefix: rawKey.slice(0, 8),
          key_hash: keyHash,
          scopes: [],
          expires_at: new Date(Date.now() - 60_000).toISOString(), // expired
          last_used_at: null,
          created_at: '2026-01-01',
          revoked_at: null,
        }],
      });

      await expect(service.validate(rawKey)).rejects.toThrow(UnauthorizedException);
    });
  });

  // ── revoke ─────────────────────────────────────────────────────────────────

  describe('revoke', () => {
    it('revokes an API key', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 1 });

      await expect(service.revoke('key-1', 'admin')).resolves.not.toThrow();
    });

    it('throws NotFoundException for already revoked key', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 0 });

      await expect(service.revoke('key-1', 'admin')).rejects.toThrow(NotFoundException);
    });
  });
});

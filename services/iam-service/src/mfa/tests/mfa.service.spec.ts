import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  UnauthorizedException,
} from '@nestjs/common';
import { MfaService } from '../mfa.service';

const mockQuery = jest.fn();
const mockDb = { query: mockQuery } as never;

describe('MfaService', () => {
  let service: MfaService;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MfaService,
        { provide: 'DATABASE_POOL', useValue: mockDb },
      ],
    }).compile();

    service = module.get<MfaService>(MfaService);
  });

  // ── initiateTotpSetup ──────────────────────────────────────────────────────

  describe('initiateTotpSetup', () => {
    it('returns secret and QR code for new setup', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] }); // no existing config
      mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [] }); // UPSERT

      const result = await service.initiateTotpSetup('user-1', 'alice@test.com');

      expect(result).toHaveProperty('secret');
      expect(result).toHaveProperty('qrCode');
      expect(result).toHaveProperty('otpAuthUrl');
    });

    it('throws ConflictException if MFA already verified', async () => {
      mockQuery.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ id: 'existing', verified_at: new Date().toISOString() }],
      });

      await expect(
        service.initiateTotpSetup('user-1', 'alice@test.com'),
      ).rejects.toThrow(ConflictException);
    });
  });

  // ── verifySetup ────────────────────────────────────────────────────────────

  describe('verifySetup', () => {
    it('throws BadRequestException when no pending setup exists', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] });

      await expect(
        service.verifySetup('user-1', { code: '123456' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws UnauthorizedException on invalid TOTP code', async () => {
      mockQuery.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ method: 'TOTP', totp_secret: 'JBSWY3DPEHPK3PXP' }],
      });

      // otplib will return false for code '000000' on the test secret
      await expect(
        service.verifySetup('user-1', { code: '000000' }),
      ).rejects.toThrow(UnauthorizedException);
    });
  });

  // ── disable ────────────────────────────────────────────────────────────────

  describe('disable', () => {
    it('throws BadRequestException when MFA is enforced', async () => {
      mockQuery.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ password_hash: '$2b$12$test', mfa_enforced: true }],
      });

      await expect(service.disable('user-1', 'pass', '123456')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws UnauthorizedException on wrong password', async () => {
      mockQuery.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ password_hash: '$2b$12$test', mfa_enforced: false }],
      });

      const bcrypt = await import('bcrypt');
      jest.spyOn(bcrypt, 'compare').mockResolvedValueOnce(false as never);

      await expect(service.disable('user-1', 'wrongpass', '123456')).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });

  // ── verifyCode ─────────────────────────────────────────────────────────────

  describe('verifyCode', () => {
    it('returns false when no MFA config exists', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] });

      const result = await service.verifyCode('user-1', '123456');
      expect(result).toBe(false);
    });

    it('consumes a valid backup code and returns true', async () => {
      const crypto = await import('crypto');
      const code = 'ABCD1234EF';
      const hash = crypto.createHash('sha256').update(code).digest('hex');

      mockQuery
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [{ method: 'TOTP', totp_secret: null, backup_codes: [hash, 'otherhash'] }],
        }) // SELECT mfa_configs
        .mockResolvedValueOnce({ rowCount: 1 }); // UPDATE (remove used code)

      const result = await service.verifyCode('user-1', code);
      expect(result).toBe(true);
      // backup code was removed
      expect(mockQuery.mock.calls[1][1][0]).toHaveLength(1);
    });
  });
});

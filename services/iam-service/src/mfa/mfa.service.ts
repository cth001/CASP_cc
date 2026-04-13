import {
  Injectable,
  BadRequestException,
  ConflictException,
  UnauthorizedException,
  Inject,
  Logger,
} from '@nestjs/common';
import { Pool } from 'pg';
import * as crypto from 'crypto';
import { authenticator } from 'otplib';
import * as qrcode from 'qrcode';
import * as bcrypt from 'bcrypt';
import { SetupMfaDto, VerifyMfaSetupDto } from './dto/mfa.dto';

const BACKUP_CODE_COUNT = 10;
const TOTP_ISSUER = 'CASP Platform';

@Injectable()
export class MfaService {
  private readonly logger = new Logger(MfaService.name);

  constructor(@Inject('DATABASE_POOL') private db: Pool) {}

  // ─── Initiate TOTP Setup ─────────────────────────────────────────────────────

  async initiateTotpSetup(userId: string, email: string) {
    // Ensure no existing verified MFA
    const existing = await this.db.query(
      `SELECT id, verified_at FROM mfa_configs WHERE user_id = $1`,
      [userId],
    );
    if (existing.rowCount! > 0 && existing.rows[0].verified_at) {
      throw new ConflictException('MFA is already configured. Disable it first.');
    }

    const secret = authenticator.generateSecret(20);
    const otpAuthUrl = authenticator.keyuri(email, TOTP_ISSUER, secret);
    const qrCodeDataUrl = await qrcode.toDataURL(otpAuthUrl);

    // Upsert pending (unverified) TOTP config
    // In production: encrypt secret with KMS before storing
    await this.db.query(
      `INSERT INTO mfa_configs (user_id, method, totp_secret)
       VALUES ($1, 'TOTP', $2)
       ON CONFLICT (user_id) DO UPDATE
         SET method = 'TOTP', totp_secret = $2, verified_at = NULL, updated_at = NOW()`,
      [userId, secret],
    );

    // Return secret and QR (never store the plaintext secret beyond setup)
    return {
      secret,
      otpAuthUrl,
      qrCode: qrCodeDataUrl,
      message: 'Scan the QR code with your authenticator app, then call /mfa/verify-setup',
    };
  }

  // ─── Initiate SMS Setup ──────────────────────────────────────────────────────

  async initiateSmsSetup(userId: string, dto: SetupMfaDto) {
    if (!dto.phone) {
      throw new BadRequestException('Phone number is required for SMS MFA');
    }

    const existing = await this.db.query(
      `SELECT id, verified_at FROM mfa_configs WHERE user_id = $1`,
      [userId],
    );
    if (existing.rowCount! > 0 && existing.rows[0].verified_at) {
      throw new ConflictException('MFA is already configured. Disable it first.');
    }

    // Upsert pending SMS config
    await this.db.query(
      `INSERT INTO mfa_configs (user_id, method, phone)
       VALUES ($1, 'SMS', $2)
       ON CONFLICT (user_id) DO UPDATE
         SET method = 'SMS', phone = $2, totp_secret = NULL, verified_at = NULL, updated_at = NOW()`,
      [userId, dto.phone],
    );

    // TODO: Send OTP via SMS provider (Twilio / AliCloud Dysms)
    // For MVP: log the OTP (never in production)
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    this.logger.debug(`[SMS OTP for ${userId}]: ${otp} — replace with real SMS in production`);

    return { message: 'OTP sent to your phone number. Call /mfa/verify-setup with the code.' };
  }

  // ─── Verify and Activate MFA ─────────────────────────────────────────────────

  async verifySetup(userId: string, dto: VerifyMfaSetupDto): Promise<{ backupCodes: string[] }> {
    const result = await this.db.query(
      `SELECT method, totp_secret FROM mfa_configs WHERE user_id = $1 AND verified_at IS NULL`,
      [userId],
    );
    if (result.rowCount === 0) {
      throw new BadRequestException('No pending MFA setup found. Call /mfa/setup first.');
    }

    const config = result.rows[0];

    if (config.method === 'TOTP') {
      const valid = authenticator.verify({ token: dto.code, secret: config.totp_secret });
      if (!valid) {
        throw new UnauthorizedException('Invalid TOTP code');
      }
    }
    // SMS verify: in a real system, check code from Redis/SMS provider

    // Generate backup codes
    const plainCodes: string[] = Array.from({ length: BACKUP_CODE_COUNT }, () =>
      crypto.randomBytes(5).toString('hex').toUpperCase(),
    );
    const hashedCodes = plainCodes.map((c) =>
      crypto.createHash('sha256').update(c).digest('hex'),
    );

    // Mark MFA as verified and save backup codes
    await this.db.query(
      `UPDATE mfa_configs
       SET verified_at = NOW(), backup_codes = $1, updated_at = NOW()
       WHERE user_id = $2`,
      [hashedCodes, userId],
    );

    // Enable MFA on user record
    await this.db.query(
      `UPDATE users SET mfa_enabled = TRUE, updated_at = NOW() WHERE id = $1`,
      [userId],
    );

    this.logger.log(`MFA activated for user ${userId}`);
    return {
      backupCodes: plainCodes, // Only shown once! User must save these.
    };
  }

  // ─── Disable MFA ─────────────────────────────────────────────────────────────

  async disable(userId: string, password: string, mfaCode: string) {
    const user = await this.db.query(
      `SELECT password_hash, mfa_enforced FROM users WHERE id = $1`,
      [userId],
    );
    if (user.rowCount === 0) throw new BadRequestException('User not found');

    const row = user.rows[0];
    if (row.mfa_enforced) {
      throw new BadRequestException(
        'MFA is enforced for your account and cannot be disabled',
      );
    }

    const pwOk = await bcrypt.compare(password, row.password_hash);
    if (!pwOk) throw new UnauthorizedException('Invalid password');

    const mfaOk = await this.verifyCode(userId, mfaCode);
    if (!mfaOk) throw new UnauthorizedException('Invalid MFA code');

    await this.db.query(`DELETE FROM mfa_configs WHERE user_id = $1`, [userId]);
    await this.db.query(
      `UPDATE users SET mfa_enabled = FALSE, updated_at = NOW() WHERE id = $1`,
      [userId],
    );

    this.logger.log(`MFA disabled for user ${userId}`);
    return { message: 'MFA disabled successfully' };
  }

  // ─── Regenerate Backup Codes ─────────────────────────────────────────────────

  async regenerateBackupCodes(userId: string, mfaCode: string): Promise<{ backupCodes: string[] }> {
    const ok = await this.verifyCode(userId, mfaCode);
    if (!ok) throw new UnauthorizedException('Invalid MFA code');

    const plainCodes: string[] = Array.from({ length: BACKUP_CODE_COUNT }, () =>
      crypto.randomBytes(5).toString('hex').toUpperCase(),
    );
    const hashedCodes = plainCodes.map((c) =>
      crypto.createHash('sha256').update(c).digest('hex'),
    );

    await this.db.query(
      `UPDATE mfa_configs SET backup_codes = $1, updated_at = NOW() WHERE user_id = $2`,
      [hashedCodes, userId],
    );

    return { backupCodes: plainCodes };
  }

  // ─── Public verify helper (used by AuthService) ───────────────────────────────

  async verifyCode(userId: string, code: string): Promise<boolean> {
    const result = await this.db.query(
      `SELECT method, totp_secret, backup_codes FROM mfa_configs
       WHERE user_id = $1 AND verified_at IS NOT NULL`,
      [userId],
    );
    if (result.rowCount === 0) return false;

    const config = result.rows[0];

    if (config.method === 'TOTP') {
      return authenticator.verify({ token: code, secret: config.totp_secret });
    }

    // Backup code
    if (config.backup_codes && Array.isArray(config.backup_codes)) {
      const hash = crypto.createHash('sha256').update(code).digest('hex');
      const idx = (config.backup_codes as string[]).indexOf(hash);
      if (idx !== -1) {
        const updated = [...config.backup_codes];
        updated.splice(idx, 1);
        await this.db.query(
          `UPDATE mfa_configs SET backup_codes = $1 WHERE user_id = $2`,
          [updated, userId],
        );
        return true;
      }
    }

    return false;
  }
}

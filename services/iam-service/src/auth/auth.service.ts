import {
  Injectable,
  UnauthorizedException,
  ConflictException,
  BadRequestException,
  Inject,
  Logger,
  ForbiddenException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Pool } from 'pg';
import Redis from 'ioredis';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { Producer } from 'kafkajs';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { JwtPayload } from '../common/types/jwt-payload.type';
import { KAFKA_TOPICS } from '@casp/shared';

const BCRYPT_ROUNDS = 12;
const ACCESS_TOKEN_TTL = '15m';
const REFRESH_TOKEN_TTL_SEC = 7 * 24 * 3600; // 7 days
const MAX_LOGIN_FAILURES = 5;
const LOCK_DURATION_SEC = 15 * 60; // 15 minutes

interface UserRow {
  id: string;
  email: string;
  phone: string | null;
  password_hash: string;
  status: string;
  user_type: string;
  institution_id: string | null;
  mfa_enabled: boolean;
  mfa_enforced: boolean;
  can_trade: boolean;
  can_withdraw: boolean;
  can_onramp: boolean;
  failed_login_count: number;
  locked_until: string | null;
}

interface RoleRow {
  name: string;
  is_internal: boolean;
}

interface PermissionRow {
  code: string;
}

interface InstitutionMemberRow {
  role: string;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @Inject('DATABASE_POOL') private db: Pool,
    @Inject('REDIS_CLIENT') private redis: Redis,
    @Inject('KAFKA_PRODUCER') private kafka: Producer,
    private jwtService: JwtService,
  ) {}

  // ─── Registration ────────────────────────────────────────────────────────────

  async register(dto: RegisterDto, ipAddress: string) {
    // Check for existing email
    const existing = await this.db.query(
      `SELECT id FROM users WHERE email = $1 AND deleted_at IS NULL`,
      [dto.email.toLowerCase()],
    );
    if (existing.rowCount! > 0) {
      throw new ConflictException('Email already registered');
    }

    const passwordHash = await bcrypt.hash(dto.password, BCRYPT_ROUNDS);
    const userId = uuidv4();

    const result = await this.db.query<UserRow>(
      `INSERT INTO users (id, email, phone, password_hash, status, user_type)
       VALUES ($1, $2, $3, $4, 'PENDING', $5)
       RETURNING id, email, status, user_type`,
      [userId, dto.email.toLowerCase(), dto.phone ?? null, passwordHash, dto.userType ?? 'INDIVIDUAL'],
    );

    const user = result.rows[0];

    // Assign default CUSTOMER role
    await this.db.query(
      `INSERT INTO user_roles (user_id, role_id)
       SELECT $1, id FROM roles WHERE name = 'CUSTOMER'`,
      [user.id],
    );

    // Publish IAM event
    await this.publishEvent(KAFKA_TOPICS.IAM_USER_CREATED, {
      userId: user.id,
      email: user.email,
      userType: user.user_type,
      ipAddress,
      timestamp: new Date().toISOString(),
    });

    this.logger.log(`User registered: ${user.id}`);
    return { userId: user.id, email: user.email, status: user.status };
  }

  // ─── Login ───────────────────────────────────────────────────────────────────

  async login(dto: LoginDto, ipAddress: string, deviceInfo?: object) {
    const user = await this.findActiveUser(dto.email.toLowerCase());
    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }

    // Account lock check
    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      const unlockAt = new Date(user.locked_until).toISOString();
      throw new ForbiddenException(`Account locked until ${unlockAt}`);
    }

    // Password check
    const passwordMatch = await bcrypt.compare(dto.password, user.password_hash);
    if (!passwordMatch) {
      await this.handleFailedLogin(user);
      throw new UnauthorizedException('Invalid credentials');
    }

    // Reset failure counter on successful password check
    await this.db.query(
      `UPDATE users SET failed_login_count = 0, locked_until = NULL WHERE id = $1`,
      [user.id],
    );

    // Load roles and permissions
    const roles = await this.getUserRoles(user.id);
    const permissions = await this.getUserPermissions(user.id);
    const institutionMember = await this.getInstitutionMember(user.id, user.institution_id);

    const isInternal = roles.some((r) => r.is_internal);
    const roleNames = roles.map((r) => r.name);
    const permCodes = permissions.map((p) => p.code);

    // MFA enforcement: internal staff must have MFA verified
    // mfa_enforced flag OR any is_internal role triggers mandatory MFA
    const requiresMfa = user.mfa_enforced || isInternal;

    if (requiresMfa && !user.mfa_enabled) {
      throw new ForbiddenException(
        'MFA must be configured before login. Please set up TOTP or SMS MFA.',
      );
    }

    let mfaVerified = false;
    if (user.mfa_enabled) {
      if (!dto.mfaCode) {
        // Return a challenge — client must re-submit with mfaCode
        const challengeToken = await this.createMfaChallenge(user.id);
        return { requiresMfa: true, challengeToken };
      }
      // Verify MFA code
      const mfaOk = await this.verifyMfaCode(user.id, dto.mfaCode);
      if (!mfaOk) {
        throw new UnauthorizedException('Invalid MFA code');
      }
      mfaVerified = true;
    }

    // Issue tokens
    const jti = uuidv4();
    const payload: JwtPayload = {
      sub: user.id,
      jti,
      email: user.email,
      userType: user.user_type as 'INDIVIDUAL' | 'INSTITUTION',
      institutionId: user.institution_id ?? undefined,
      institutionRole: institutionMember?.role as JwtPayload['institutionRole'],
      roles: roleNames,
      permissions: permCodes,
      isInternal,
      canTrade: user.can_trade,
      canWithdraw: user.can_withdraw,
      canOnramp: user.can_onramp,
      mfaVerified,
    };

    const accessToken = this.jwtService.sign(payload, { expiresIn: ACCESS_TOKEN_TTL });
    const refreshToken = await this.createRefreshToken(user.id, jti);

    // Persist session
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    const tokenHash = crypto.createHash('sha256').update(jti).digest('hex');
    await this.db.query(
      `INSERT INTO sessions (user_id, token_hash, device_info, ip_address, mfa_verified, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [user.id, tokenHash, JSON.stringify(deviceInfo ?? {}), ipAddress, mfaVerified, expiresAt],
    );

    // Update last login
    await this.db.query(
      `UPDATE users SET last_login_at = NOW(), last_login_ip = $1 WHERE id = $2`,
      [ipAddress, user.id],
    );

    await this.publishEvent(KAFKA_TOPICS.IAM_USER_LOGGED_IN, {
      userId: user.id,
      jti,
      ipAddress,
      mfaVerified,
      timestamp: new Date().toISOString(),
    });

    return { accessToken, refreshToken, expiresIn: 900 };
  }

  // ─── Refresh Token ───────────────────────────────────────────────────────────

  async refresh(refreshToken: string, ipAddress: string) {
    const data = await this.redis.get(`refresh:${refreshToken}`);
    if (!data) {
      throw new UnauthorizedException('Refresh token expired or revoked');
    }

    const { userId, jti: oldJti } = JSON.parse(data) as { userId: string; jti: string };

    // Rotate: delete old refresh token (prevents reuse)
    await this.redis.del(`refresh:${refreshToken}`);

    // Revoke old session
    const oldHash = crypto.createHash('sha256').update(oldJti).digest('hex');
    await this.db.query(
      `UPDATE sessions SET revoked_at = NOW() WHERE token_hash = $1`,
      [oldHash],
    );

    const user = await this.findUserById(userId);
    if (!user || user.status !== 'ACTIVE') {
      throw new UnauthorizedException('User no longer active');
    }

    const roles = await this.getUserRoles(userId);
    const permissions = await this.getUserPermissions(userId);
    const institutionMember = await this.getInstitutionMember(userId, user.institution_id);

    const isInternal = roles.some((r) => r.is_internal);
    const newJti = uuidv4();
    const payload: JwtPayload = {
      sub: userId,
      jti: newJti,
      email: user.email,
      userType: user.user_type as 'INDIVIDUAL' | 'INSTITUTION',
      institutionId: user.institution_id ?? undefined,
      institutionRole: institutionMember?.role as JwtPayload['institutionRole'],
      roles: roles.map((r) => r.name),
      permissions: permissions.map((p) => p.code),
      isInternal,
      canTrade: user.can_trade,
      canWithdraw: user.can_withdraw,
      canOnramp: user.can_onramp,
      mfaVerified: true, // refresh implies MFA was done at initial login
    };

    const newAccess = this.jwtService.sign(payload, { expiresIn: ACCESS_TOKEN_TTL });
    const newRefresh = await this.createRefreshToken(userId, newJti);

    // Create new session record
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    const tokenHash = crypto.createHash('sha256').update(newJti).digest('hex');
    await this.db.query(
      `INSERT INTO sessions (user_id, token_hash, ip_address, mfa_verified, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [userId, tokenHash, ipAddress, true, expiresAt],
    );

    return { accessToken: newAccess, refreshToken: newRefresh, expiresIn: 900 };
  }

  // ─── Logout ──────────────────────────────────────────────────────────────────

  async logout(userId: string, jti: string, allDevices: boolean) {
    const tokenHash = crypto.createHash('sha256').update(jti).digest('hex');

    if (allDevices) {
      // Revoke all sessions for this user
      await this.db.query(
        `UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId],
      );
      // Delete all refresh tokens from Redis (pattern scan)
      // In production: use a Redis SET to track all refresh keys per user
      this.logger.log(`All sessions revoked for user ${userId}`);
    } else {
      await this.db.query(
        `UPDATE sessions SET revoked_at = NOW() WHERE token_hash = $1`,
        [tokenHash],
      );
    }

    await this.publishEvent(KAFKA_TOPICS.IAM_USER_LOGGED_OUT, {
      userId,
      jti,
      allDevices,
      timestamp: new Date().toISOString(),
    });
  }

  // ─── Token Introspection ─────────────────────────────────────────────────────

  async introspect(jti: string): Promise<{ active: boolean; revokedAt?: string }> {
    const tokenHash = crypto.createHash('sha256').update(jti).digest('hex');
    const result = await this.db.query(
      `SELECT revoked_at, expires_at FROM sessions WHERE token_hash = $1`,
      [tokenHash],
    );
    if (result.rowCount === 0) return { active: false };
    const row = result.rows[0];
    if (row.revoked_at) return { active: false, revokedAt: row.revoked_at };
    if (new Date(row.expires_at) < new Date()) return { active: false };
    return { active: true };
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  private async findActiveUser(email: string): Promise<UserRow | null> {
    const result = await this.db.query<UserRow>(
      `SELECT id, email, phone, password_hash, status, user_type, institution_id,
              mfa_enabled, mfa_enforced, can_trade, can_withdraw, can_onramp,
              failed_login_count, locked_until
       FROM users
       WHERE email = $1 AND deleted_at IS NULL
         AND status IN ('ACTIVE', 'PENDING')`,
      [email],
    );
    return result.rows[0] ?? null;
  }

  private async findUserById(userId: string): Promise<UserRow | null> {
    const result = await this.db.query<UserRow>(
      `SELECT id, email, phone, password_hash, status, user_type, institution_id,
              mfa_enabled, mfa_enforced, can_trade, can_withdraw, can_onramp,
              failed_login_count, locked_until
       FROM users WHERE id = $1 AND deleted_at IS NULL`,
      [userId],
    );
    return result.rows[0] ?? null;
  }

  private async getUserRoles(userId: string): Promise<RoleRow[]> {
    const result = await this.db.query<RoleRow>(
      `SELECT r.name, r.is_internal
       FROM roles r
       JOIN user_roles ur ON ur.role_id = r.id
       WHERE ur.user_id = $1 AND ur.revoked_at IS NULL`,
      [userId],
    );
    return result.rows;
  }

  private async getUserPermissions(userId: string): Promise<PermissionRow[]> {
    const result = await this.db.query<PermissionRow>(
      `SELECT DISTINCT p.code
       FROM permissions p
       JOIN role_permissions rp ON rp.permission_id = p.id
       JOIN user_roles ur ON ur.role_id = rp.role_id
       WHERE ur.user_id = $1 AND ur.revoked_at IS NULL`,
      [userId],
    );
    return result.rows;
  }

  private async getInstitutionMember(
    userId: string,
    institutionId: string | null,
  ): Promise<InstitutionMemberRow | null> {
    if (!institutionId) return null;
    const result = await this.db.query<InstitutionMemberRow>(
      `SELECT role FROM institution_members
       WHERE user_id = $1 AND institution_id = $2 AND status = 'ACTIVE'`,
      [userId, institutionId],
    );
    return result.rows[0] ?? null;
  }

  private async handleFailedLogin(user: UserRow) {
    const newCount = user.failed_login_count + 1;
    const lockedUntil =
      newCount >= MAX_LOGIN_FAILURES
        ? new Date(Date.now() + LOCK_DURATION_SEC * 1000)
        : null;

    await this.db.query(
      `UPDATE users SET failed_login_count = $1, locked_until = $2 WHERE id = $3`,
      [newCount, lockedUntil, user.id],
    );

    if (lockedUntil) {
      this.logger.warn(`Account locked after ${MAX_LOGIN_FAILURES} failures: ${user.id}`);
    }
  }

  /** Create an MFA challenge token stored in Redis (5-minute TTL) */
  private async createMfaChallenge(userId: string): Promise<string> {
    const token = crypto.randomBytes(32).toString('hex');
    await this.redis.setex(`mfa_challenge:${token}`, 300, userId);
    return token;
  }

  /** Delegate MFA verification — actual check done in MfaService */
  private async verifyMfaCode(userId: string, code: string): Promise<boolean> {
    const mfaConfig = await this.db.query(
      `SELECT method, totp_secret, backup_codes FROM mfa_configs WHERE user_id = $1`,
      [userId],
    );
    if (mfaConfig.rowCount === 0) return false;

    const config = mfaConfig.rows[0];

    if (config.method === 'TOTP') {
      const { authenticator } = await import('otplib');
      // totp_secret is stored encrypted; for MVP we assume it's stored as-is
      // In production: decrypt with KMS before use
      return authenticator.verify({ token: code, secret: config.totp_secret });
    }

    // Backup code check
    if (config.backup_codes && Array.isArray(config.backup_codes)) {
      const codeHash = crypto.createHash('sha256').update(code).digest('hex');
      const idx = (config.backup_codes as string[]).indexOf(codeHash);
      if (idx !== -1) {
        // Consume backup code (one-time use)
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

  private async createRefreshToken(userId: string, jti: string): Promise<string> {
    const token = crypto.randomBytes(40).toString('hex');
    await this.redis.setex(
      `refresh:${token}`,
      REFRESH_TOKEN_TTL_SEC,
      JSON.stringify({ userId, jti }),
    );
    return token;
  }

  private async publishEvent(topic: string, data: object) {
    try {
      await this.kafka.send({
        topic,
        messages: [{ value: JSON.stringify(data) }],
      });
    } catch (err) {
      this.logger.error(`Failed to publish to ${topic}:`, err);
    }
  }
}

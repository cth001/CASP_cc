import {
  Injectable, Logger, Inject,
  NotFoundException, ConflictException, ForbiddenException,
  BadRequestException, UnauthorizedException, ServiceUnavailableException,
} from '@nestjs/common';
import { Pool } from 'pg';
import Redis from 'ioredis';
import { IamClientService } from '../common/iam-client.service';
import { KafkaProducerService } from '../kafka/kafka-producer.service';
import {
  CreateAuthorizationDto, VerifyAuthorizationDto, DenyAuthorizationDto,
  ListAuthorizationsDto, AuthorizationRow,
} from './dto/authorization.dto';

// Redis sorted set key: score = expiresAt epoch ms
const AUTH_EXPIRY_KEY = 'auth:expiry';

// Default TTL for authorization requests (5 minutes)
const DEFAULT_TTL_SECONDS = 300;

@Injectable()
export class AuthorizationService {
  private readonly logger = new Logger(AuthorizationService.name);

  constructor(
    @Inject('DATABASE_POOL') private readonly db: Pool,
    @Inject('REDIS_CLIENT')  private readonly redis: Redis,
    private readonly iamClient: IamClientService,
    private readonly kafka: KafkaProducerService,
  ) {}

  // ── createAuthorization ───────────────────────────────────────────────────

  /**
   * Create an authorization request for a given reference (e.g. a quote).
   *
   * Idempotent: if a PENDING authorization already exists for the same
   * referenceId it is returned as-is (no duplicate). If a CONFIRMED
   * authorization exists a 409 Conflict is thrown (already authorized).
   */
  async createAuthorization(
    dto: CreateAuthorizationDto,
    userId: string,
    institutionId?: string | null,
  ): Promise<AuthorizationRow> {
    const referenceType = dto.referenceType ?? 'QUOTE';
    const authMethod    = dto.authMethod    ?? 'TOTP';
    const ttlSeconds    = dto.ttlSeconds    ?? parseInt(process.env.AUTH_TTL_SECONDS ?? String(DEFAULT_TTL_SECONDS), 10);

    // ── Idempotency / conflict check ───────────────────────────────
    const existing = await this.db.query<AuthorizationRow>(
      `SELECT * FROM trade_authorizations
       WHERE reference_id = $1 AND status IN ('PENDING', 'CONFIRMED')
       ORDER BY created_at DESC
       LIMIT 1`,
      [dto.referenceId],
    );

    if (existing.rowCount && existing.rowCount > 0) {
      const row = existing.rows[0];
      if (row.status === 'CONFIRMED') {
        throw new ConflictException(
          `Reference ${dto.referenceId} has already been authorized (CONFIRMED)`,
        );
      }
      // PENDING — idempotent return
      this.logger.debug(`Returning existing PENDING authorization ${row.id} for ref ${dto.referenceId}`);
      return row;
    }

    // ── Create new PENDING authorization ───────────────────────────
    const expiresAt = new Date(Date.now() + ttlSeconds * 1_000);

    const result = await this.db.query<AuthorizationRow>(
      `INSERT INTO trade_authorizations
         (reference_id, reference_type, user_id, institution_id, auth_method, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [dto.referenceId, referenceType, userId, institutionId ?? null, authMethod, expiresAt],
    );

    const authorization = result.rows[0];

    // Track in Redis sorted set for batch expiry
    try {
      await this.redis.zadd(AUTH_EXPIRY_KEY, expiresAt.getTime(), authorization.id);
    } catch (err) {
      // Redis failure does not block creation; scheduler will catch via DB query
      this.logger.warn(`Failed to add authorization ${authorization.id} to Redis expiry set: ${(err as Error).message}`);
    }

    this.logger.log(
      `Authorization created: ${authorization.id} for ${referenceType}:${dto.referenceId} ` +
      `user=${userId} TTL=${ttlSeconds}s method=${authMethod}`,
    );

    return authorization;
  }

  // ── verifyAuthorization ───────────────────────────────────────────────────

  /**
   * Submit a TOTP/PIN code to confirm the authorization.
   *
   * On success: status → CONFIRMED, publishes AUTHORIZATION_CONFIRMED.
   * On wrong code: increments attempt_count. When attempt_count >= max_attempts
   *   the authorization is auto-DENIED (publishes AUTHORIZATION_DENIED).
   * On IAM failure: throws ServiceUnavailableException (fail-closed).
   */
  async verifyAuthorization(
    authId: string,
    dto: VerifyAuthorizationDto,
    userId: string,
  ): Promise<AuthorizationRow> {
    const authorization = await this.findAndValidatePending(authId, userId);

    // ── Call IAM to verify MFA code (fail-closed) ──────────────────
    let isValid: boolean;
    try {
      isValid = await this.iamClient.verifyMfa(userId, dto.code);
    } catch (err) {
      if (err instanceof ServiceUnavailableException) throw err;
      throw new ServiceUnavailableException('MFA verification failed — IAM service error');
    }

    if (isValid) {
      return this.confirmAuthorization(authorization);
    } else {
      return this.handleFailedAttempt(authorization);
    }
  }

  // ── denyAuthorization ─────────────────────────────────────────────────────

  /**
   * Explicitly deny a PENDING authorization (user-initiated cancel).
   */
  async denyAuthorization(
    authId: string,
    userId: string,
    dto: DenyAuthorizationDto = {},
  ): Promise<void> {
    const authorization = await this.findAndValidatePending(authId, userId);
    const reason = dto.reason ?? 'USER_DENIED';

    await this.db.query(
      `UPDATE trade_authorizations
       SET status = 'DENIED', denied_at = NOW(), denial_reason = $1
       WHERE id = $2`,
      [reason, authId],
    );

    // Remove from Redis expiry tracking
    try {
      await this.redis.zrem(AUTH_EXPIRY_KEY, authId);
    } catch {/* non-critical */}

    void this.kafka.publishAuthorizationDenied(
      authId, authorization.reference_id, authorization.reference_type,
      userId, authorization.institution_id, reason,
    );

    this.logger.log(`Authorization DENIED: ${authId} by user ${userId} — reason: ${reason}`);
  }

  // ── getAuthorization ──────────────────────────────────────────────────────

  async getAuthorization(authId: string, userId: string): Promise<AuthorizationRow> {
    const result = await this.db.query<AuthorizationRow>(
      `SELECT * FROM trade_authorizations WHERE id = $1`,
      [authId],
    );
    if (!result.rowCount) {
      throw new NotFoundException(`Authorization ${authId} not found`);
    }
    const auth = result.rows[0];
    if (auth.user_id !== userId) {
      throw new ForbiddenException('You do not have access to this authorization');
    }
    return auth;
  }

  // ── listAuthorizations ────────────────────────────────────────────────────

  async listAuthorizations(
    userId: string,
    filters: ListAuthorizationsDto,
  ): Promise<AuthorizationRow[]> {
    const conditions: string[] = ['user_id = $1'];
    const params: unknown[] = [userId];
    let idx = 2;

    if (filters.status) {
      conditions.push(`status = $${idx++}`);
      params.push(filters.status);
    }
    if (filters.referenceType) {
      conditions.push(`reference_type = $${idx++}`);
      params.push(filters.referenceType);
    }

    const limit  = filters.limit  ?? 20;
    const offset = filters.offset ?? 0;

    params.push(limit, offset);

    const result = await this.db.query<AuthorizationRow>(
      `SELECT * FROM trade_authorizations
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT $${idx++} OFFSET $${idx}`,
      params,
    );

    return result.rows;
  }

  // ── expireAuthorizations (called by scheduler) ────────────────────────────

  /**
   * Batch-expire PENDING authorizations that have passed their TTL.
   * Reads from Redis sorted set for O(log N) lookup; falls back to DB
   * if Redis is unavailable.
   */
  async expireAuthorizations(): Promise<void> {
    let expiredIds: string[];

    try {
      expiredIds = await this.redis.zrangebyscore(AUTH_EXPIRY_KEY, '-inf', Date.now());
    } catch (err) {
      this.logger.warn(`Redis unavailable — falling back to DB expiry scan: ${(err as Error).message}`);
      // Fallback: query DB directly
      const fallback = await this.db.query<{ id: string }>(
        `SELECT id FROM trade_authorizations
         WHERE status = 'PENDING' AND expires_at <= NOW()
         LIMIT 200`,
      );
      expiredIds = fallback.rows.map((r) => r.id);
    }

    if (expiredIds.length === 0) return;

    // Batch UPDATE: only PENDING rows (already-terminal rows are safe no-ops)
    const updateResult = await this.db.query<AuthorizationRow>(
      `UPDATE trade_authorizations
       SET status = 'EXPIRED', expired_at = NOW()
       WHERE id = ANY($1) AND status = 'PENDING'
       RETURNING *`,
      [expiredIds],
    );

    const actuallyExpired = updateResult.rows;

    // Remove processed IDs from Redis (including already-terminal ones)
    if (expiredIds.length > 0) {
      try {
        await this.redis.zrem(AUTH_EXPIRY_KEY, ...expiredIds);
      } catch (err) {
        this.logger.warn(`Failed to zrem expired IDs from Redis: ${(err as Error).message}`);
      }
    }

    // Publish Kafka events for each newly expired authorization
    for (const auth of actuallyExpired) {
      void this.kafka.publishAuthorizationExpired(
        auth.id, auth.reference_id, auth.reference_type,
        auth.user_id, auth.institution_id,
      );
    }

    if (actuallyExpired.length > 0) {
      this.logger.log(`Expired ${actuallyExpired.length} authorization(s)`);
    }
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  private async findAndValidatePending(authId: string, userId: string): Promise<AuthorizationRow> {
    const result = await this.db.query<AuthorizationRow>(
      `SELECT * FROM trade_authorizations WHERE id = $1`,
      [authId],
    );
    if (!result.rowCount) {
      throw new NotFoundException(`Authorization ${authId} not found`);
    }
    const auth = result.rows[0];

    if (auth.user_id !== userId) {
      throw new ForbiddenException('You do not have access to this authorization');
    }
    if (auth.status !== 'PENDING') {
      throw new ConflictException(
        `Authorization is ${auth.status} — only PENDING authorizations can be actioned`,
      );
    }
    if (new Date(auth.expires_at) <= new Date()) {
      throw new BadRequestException(
        `Authorization ${authId} has expired — please create a new authorization request`,
      );
    }
    return auth;
  }

  private async confirmAuthorization(auth: AuthorizationRow): Promise<AuthorizationRow> {
    const result = await this.db.query<AuthorizationRow>(
      `UPDATE trade_authorizations
       SET status = 'CONFIRMED', confirmed_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [auth.id],
    );
    const confirmed = result.rows[0];

    // Remove from expiry set (no longer pending)
    try {
      await this.redis.zrem(AUTH_EXPIRY_KEY, auth.id);
    } catch {/* non-critical */}

    void this.kafka.publishAuthorizationConfirmed(
      confirmed.id, confirmed.reference_id, confirmed.reference_type,
      confirmed.user_id, confirmed.institution_id,
    );

    this.logger.log(
      `Authorization CONFIRMED: ${confirmed.id} for ${confirmed.reference_type}:${confirmed.reference_id}`,
    );
    return confirmed;
  }

  private async handleFailedAttempt(auth: AuthorizationRow): Promise<never> {
    const newCount = auth.attempt_count + 1;
    const maxed    = newCount >= auth.max_attempts;

    if (maxed) {
      // Auto-deny on max attempts
      await this.db.query(
        `UPDATE trade_authorizations
         SET status = 'DENIED', denied_at = NOW(),
             attempt_count = $1, denial_reason = 'MAX_ATTEMPTS_EXCEEDED'
         WHERE id = $2`,
        [newCount, auth.id],
      );

      try {
        await this.redis.zrem(AUTH_EXPIRY_KEY, auth.id);
      } catch {/* non-critical */}

      void this.kafka.publishAuthorizationDenied(
        auth.id, auth.reference_id, auth.reference_type,
        auth.user_id, auth.institution_id, 'MAX_ATTEMPTS_EXCEEDED',
      );

      this.logger.warn(
        `Authorization DENIED (max attempts): ${auth.id} user=${auth.user_id}`,
      );

      throw new UnauthorizedException(
        'Maximum verification attempts exceeded — authorization has been denied',
      );
    } else {
      // Increment and let user retry
      await this.db.query(
        `UPDATE trade_authorizations SET attempt_count = $1 WHERE id = $2`,
        [newCount, auth.id],
      );

      const remaining = auth.max_attempts - newCount;
      throw new UnauthorizedException(
        `Invalid code — ${remaining} attempt${remaining !== 1 ? 's' : ''} remaining`,
      );
    }
  }
}

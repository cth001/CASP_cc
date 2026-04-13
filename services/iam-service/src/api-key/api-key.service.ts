import {
  Injectable,
  NotFoundException,
  UnauthorizedException,
  Inject,
  Logger,
} from '@nestjs/common';
import { Pool } from 'pg';
import * as crypto from 'crypto';
import { CreateApiKeyDto } from './dto/api-key.dto';

interface ApiKeyRow {
  id: string;
  service_name: string;
  key_prefix: string;
  scopes: string[];
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string;
  revoked_at: string | null;
}

/**
 * Service-to-service API Key management.
 *
 * The raw key is only returned ONCE at creation time.
 * We store only SHA-256(key) in the database — the same approach used in M20 Config Service.
 *
 * Key format: casp_<random40hex> — 8-char prefix used for identification in logs.
 */
@Injectable()
export class ApiKeyService {
  private readonly logger = new Logger(ApiKeyService.name);

  constructor(@Inject('DATABASE_POOL') private db: Pool) {}

  async create(dto: CreateApiKeyDto, createdBy: string): Promise<{ key: string; record: ApiKeyRow }> {
    const rawKey = `casp_${crypto.randomBytes(20).toString('hex')}`;
    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const keyPrefix = rawKey.slice(0, 8);

    const result = await this.db.query<ApiKeyRow>(
      `INSERT INTO api_keys (service_name, key_hash, key_prefix, scopes, expires_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, service_name, key_prefix, scopes, expires_at, last_used_at, created_at, revoked_at`,
      [
        dto.serviceName,
        keyHash,
        keyPrefix,
        dto.scopes,
        dto.expiresAt ?? null,
        createdBy,
      ],
    );

    this.logger.log(
      `API key created for service "${dto.serviceName}" (prefix: ${keyPrefix}) by ${createdBy}`,
    );

    return {
      key: rawKey, // Only time the raw key is exposed
      record: result.rows[0],
    };
  }

  async list(serviceName?: string): Promise<ApiKeyRow[]> {
    const query = serviceName
      ? `SELECT id, service_name, key_prefix, scopes, expires_at, last_used_at, created_at, revoked_at
         FROM api_keys WHERE service_name = $1 ORDER BY created_at DESC`
      : `SELECT id, service_name, key_prefix, scopes, expires_at, last_used_at, created_at, revoked_at
         FROM api_keys ORDER BY service_name, created_at DESC`;
    const params = serviceName ? [serviceName] : [];
    const result = await this.db.query<ApiKeyRow>(query, params);
    return result.rows;
  }

  async revoke(id: string, revokedBy: string): Promise<void> {
    const result = await this.db.query(
      `UPDATE api_keys SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL`,
      [id],
    );
    if (result.rowCount === 0) {
      throw new NotFoundException(`API key ${id} not found or already revoked`);
    }
    this.logger.log(`API key ${id} revoked by ${revokedBy}`);
  }

  /**
   * Validate an incoming X-Service-Key header.
   * Returns the key record if valid; throws UnauthorizedException otherwise.
   * Uses timing-safe comparison to prevent timing attacks.
   */
  async validate(rawKey: string): Promise<ApiKeyRow> {
    const incomingHash = crypto.createHash('sha256').update(rawKey).digest('hex');

    const result = await this.db.query<ApiKeyRow & { key_hash: string }>(
      `SELECT id, service_name, key_prefix, key_hash, scopes, expires_at, last_used_at, created_at, revoked_at
       FROM api_keys
       WHERE key_prefix = $1 AND revoked_at IS NULL`,
      [rawKey.slice(0, 8)],
    );

    // Find matching key via timing-safe comparison
    const match = result.rows.find((row) => {
      const stored = Buffer.from(row.key_hash, 'hex');
      const incoming = Buffer.from(incomingHash, 'hex');
      if (stored.length !== incoming.length) return false;
      return crypto.timingSafeEqual(stored, incoming);
    });

    if (!match) throw new UnauthorizedException('Invalid API key');
    if (match.expires_at && new Date(match.expires_at) < new Date()) {
      throw new UnauthorizedException('API key has expired');
    }

    // Update last_used_at asynchronously (fire and forget)
    this.db
      .query(`UPDATE api_keys SET last_used_at = NOW() WHERE id = $1`, [match.id])
      .catch((err) => this.logger.error('Failed to update last_used_at:', err));

    return match;
  }
}

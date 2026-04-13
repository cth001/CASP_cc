import { Injectable, Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { InjectPool } from '../common/database.module';
import { KafkaProducerService } from '../common/kafka.module';
import { KafkaTopics } from '@casp/shared';

export interface FlagOverride {
  scopeType: 'USER' | 'ACCOUNT' | 'ASSET' | 'INSTITUTION' | 'GLOBAL';
  scopeId?: string;
  enabled: boolean;
  rolloutPct?: number;
}

export interface FeatureFlag {
  id: string;
  flagKey: string;
  description?: string;
  defaultEnabled: boolean;
  overrides: FlagOverride[];
  rolloutPct: number;
  isActive: boolean;
}

@Injectable()
export class FeatureFlagService {
  private readonly logger = new Logger(FeatureFlagService.name);
  // Cache: flagKey → FeatureFlag
  private cache = new Map<string, FeatureFlag>();

  constructor(
    @InjectPool() private readonly db: Pool,
    private readonly kafka: KafkaProducerService,
  ) {}

  async onModuleInit() {
    await this.refreshCache();
    this.logger.log(`Feature flag cache loaded (${this.cache.size} flags)`);
  }

  async refreshCache(): Promise<void> {
    const { rows } = await this.db.query<FeatureFlag>(
      `SELECT * FROM feature_flags WHERE is_active = TRUE`,
    );
    this.cache.clear();
    for (const flag of rows) {
      this.cache.set(flag.flagKey, flag);
    }
  }

  /**
   * Evaluate whether a feature is enabled for a given context.
   * Scope priority: USER > ACCOUNT > INSTITUTION > GLOBAL > default
   */
  isEnabled(
    flagKey: string,
    context?: { userId?: string; accountId?: string; institutionId?: string; assetId?: string },
  ): boolean {
    const flag = this.cache.get(flagKey);
    if (!flag || !flag.isActive) return false;

    const overrides = flag.overrides ?? [];

    // Check user-level override first (highest priority)
    if (context?.userId) {
      const userOverride = overrides.find(
        (o) => o.scopeType === 'USER' && o.scopeId === context.userId,
      );
      if (userOverride) return userOverride.enabled;
    }

    // Account-level override
    if (context?.accountId) {
      const acctOverride = overrides.find(
        (o) => o.scopeType === 'ACCOUNT' && o.scopeId === context.accountId,
      );
      if (acctOverride) return acctOverride.enabled;
    }

    // Institution-level override
    if (context?.institutionId) {
      const instOverride = overrides.find(
        (o) => o.scopeType === 'INSTITUTION' && o.scopeId === context.institutionId,
      );
      if (instOverride) return instOverride.enabled;
    }

    // Global override
    const globalOverride = overrides.find((o) => o.scopeType === 'GLOBAL');
    if (globalOverride) return globalOverride.enabled;

    // Rollout percentage (hash-based, deterministic per userId)
    if (flag.rolloutPct > 0 && flag.rolloutPct < 100 && context?.userId) {
      const hash = this.hashUserId(context.userId, flagKey);
      return hash % 100 < flag.rolloutPct;
    }

    return flag.defaultEnabled;
  }

  async setOverride(
    flagKey: string,
    override: FlagOverride,
    actorId: string,
  ): Promise<void> {
    const flag = await this.findByKey(flagKey);
    const overrides = [...(flag.overrides ?? [])];

    // Remove existing override for same scope
    const idx = overrides.findIndex(
      (o) => o.scopeType === override.scopeType && o.scopeId === override.scopeId,
    );
    if (idx >= 0) overrides.splice(idx, 1);
    overrides.push(override);

    await this.db.query(
      `UPDATE feature_flags SET overrides=$1, updated_by=$2, updated_at=NOW()
       WHERE flag_key=$3`,
      [JSON.stringify(overrides), actorId, flagKey],
    );

    // Update cache
    const cached = this.cache.get(flagKey);
    if (cached) cached.overrides = overrides;

    await this.kafka.publish(KafkaTopics.FEATURE_FLAG_UPDATED, {
      flagKey,
      override,
      changedBy: actorId,
    });
  }

  async findByKey(flagKey: string): Promise<FeatureFlag> {
    const { rows } = await this.db.query<FeatureFlag>(
      `SELECT * FROM feature_flags WHERE flag_key=$1`,
      [flagKey],
    );
    if (!rows[0]) throw new Error(`Feature flag not found: ${flagKey}`);
    return rows[0];
  }

  async listAll(): Promise<FeatureFlag[]> {
    const { rows } = await this.db.query<FeatureFlag>(
      `SELECT * FROM feature_flags ORDER BY flag_key`,
    );
    return rows;
  }

  // Deterministic hash for rollout (simple djb2)
  private hashUserId(userId: string, flagKey: string): number {
    const str = `${userId}:${flagKey}`;
    let hash = 5381;
    for (let i = 0; i < str.length; i++) {
      hash = (hash * 33) ^ str.charCodeAt(i);
    }
    return Math.abs(hash);
  }
}

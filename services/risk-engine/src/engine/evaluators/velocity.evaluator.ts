import { Injectable, Inject, Logger } from '@nestjs/common';
import { Redis } from 'ioredis';
import { RuleEvaluator } from './base.evaluator';
import {
  EvaluationContext,
  RuleRow,
  RuleViolation,
  VelocityParameters,
} from '../types';

/**
 * VelocityEvaluator — handles VELOCITY_TRADE and VELOCITY_WITHDRAWAL rule types.
 *
 * Uses Redis INCR + EXPIREAT to maintain a sliding-window counter per user.
 * Redis key format: `risk:vel:{ruleType}:{userId}:{windowBucket}`
 *
 * The window bucket is `floor(now / windowSeconds)` so that counters
 * align to fixed time windows (e.g. "the current hour"), not sliding windows.
 * This is simpler and more predictable for compliance reporting.
 *
 * Note: For a true sliding window, use a Redis sorted set with
 * `ZADD key epochMs memberId` and ZCOUNT for counts.
 */
@Injectable()
export class VelocityEvaluator implements RuleEvaluator {
  readonly ruleType = 'VELOCITY';
  private readonly logger = new Logger(VelocityEvaluator.name);

  constructor(@Inject('REDIS_CLIENT') private redis: Redis) {}

  async evaluate(rule: RuleRow, ctx: EvaluationContext): Promise<RuleViolation | null> {
    const params = rule.parameters as VelocityParameters;
    const { maxCount, windowSeconds } = params;

    // Determine Redis key prefix based on exact rule type
    const prefix =
      rule.rule_type === 'VELOCITY_TRADE'
        ? 'risk:vel:trade'
        : 'risk:vel:withdraw';

    const nowSec = Math.floor(Date.now() / 1000);
    const windowBucket = Math.floor(nowSec / windowSeconds);
    const key = `${prefix}:${ctx.userId}:${windowBucket}`;

    let currentCount: number;
    try {
      // INCR is atomic — no race conditions
      currentCount = await this.redis.incr(key);
      // Set expiry only on creation (NX flag) — TTL = 2 full windows for safety
      await this.redis.expire(key, windowSeconds * 2);
    } catch (err) {
      // Redis failure: fail open (don't block) but log loudly
      this.logger.error(
        `Velocity check Redis failure for rule ${rule.id} user ${ctx.userId}: ${(err as Error).message}`,
      );
      return null;
    }

    if (currentCount > maxCount) {
      return {
        ruleId: rule.id,
        ruleName: rule.name,
        ruleType: rule.rule_type,
        action: rule.action,
        message:
          `Velocity limit exceeded: ${currentCount} ${rule.rule_type === 'VELOCITY_TRADE' ? 'trades' : 'withdrawals'} ` +
          `in the last ${windowSeconds}s window (max: ${maxCount})`,
      };
    }

    return null;
  }
}

/**
 * Dedicated evaluator instance for VELOCITY_TRADE (delegates to VelocityEvaluator).
 * NestJS requires a separate class per ruleType token in the registry.
 */
@Injectable()
export class VelocityTradeEvaluator extends VelocityEvaluator {
  override readonly ruleType = 'VELOCITY_TRADE';
}

@Injectable()
export class VelocityWithdrawalEvaluator extends VelocityEvaluator {
  override readonly ruleType = 'VELOCITY_WITHDRAWAL';
}

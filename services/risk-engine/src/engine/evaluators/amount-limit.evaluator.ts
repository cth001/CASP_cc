import { Injectable, Inject, Logger } from '@nestjs/common';
import { Redis } from 'ioredis';
import { RuleEvaluator } from './base.evaluator';
import {
  EvaluationContext,
  RuleRow,
  RuleViolation,
  AmountLimitParameters,
  DailyLimitParameters,
} from '../types';

/**
 * AmountLimitEvaluator — handles AMOUNT_LIMIT_TRADE and AMOUNT_LIMIT_WITHDRAWAL.
 *
 * Compares the single-transaction USD value against the configured ceiling.
 * USD value is populated on the context by the engine before calling evaluators
 * (sourced from M20 Config Service pricing or a static exchange rate).
 */
@Injectable()
export class AmountLimitTradeEvaluator implements RuleEvaluator {
  readonly ruleType = 'AMOUNT_LIMIT_TRADE';
  private readonly logger = new Logger(AmountLimitTradeEvaluator.name);

  async evaluate(rule: RuleRow, ctx: EvaluationContext): Promise<RuleViolation | null> {
    if (!ctx.estimatedUsdValue) {
      // Cannot evaluate without USD value — fail open but log
      this.logger.warn(
        `AMOUNT_LIMIT_TRADE rule ${rule.id}: no estimatedUsdValue on context — skipping`,
      );
      return null;
    }

    const params = rule.parameters as AmountLimitParameters;
    const maxUsd = parseFloat(params.maxAmountUsd);
    const tradeUsd = parseFloat(ctx.estimatedUsdValue);

    if (tradeUsd > maxUsd) {
      return {
        ruleId: rule.id,
        ruleName: rule.name,
        ruleType: rule.rule_type,
        action: rule.action,
        message:
          `Trade amount $${tradeUsd.toFixed(2)} USD exceeds single-trade limit of ` +
          `$${maxUsd.toLocaleString()} USD`,
      };
    }

    return null;
  }
}

@Injectable()
export class AmountLimitWithdrawalEvaluator implements RuleEvaluator {
  readonly ruleType = 'AMOUNT_LIMIT_WITHDRAWAL';
  private readonly logger = new Logger(AmountLimitWithdrawalEvaluator.name);

  async evaluate(rule: RuleRow, ctx: EvaluationContext): Promise<RuleViolation | null> {
    if (!ctx.estimatedUsdValueWithdrawal) {
      this.logger.warn(
        `AMOUNT_LIMIT_WITHDRAWAL rule ${rule.id}: no estimatedUsdValueWithdrawal — skipping`,
      );
      return null;
    }

    const params = rule.parameters as AmountLimitParameters;
    const maxUsd = parseFloat(params.maxAmountUsd);
    const withdrawUsd = parseFloat(ctx.estimatedUsdValueWithdrawal);

    if (withdrawUsd > maxUsd) {
      return {
        ruleId: rule.id,
        ruleName: rule.name,
        ruleType: rule.rule_type,
        action: rule.action,
        message:
          `Withdrawal amount $${withdrawUsd.toFixed(2)} USD exceeds single-withdrawal limit of ` +
          `$${maxUsd.toLocaleString()} USD`,
      };
    }

    return null;
  }
}

/**
 * DailyLimitEvaluator — DAILY_LIMIT_TRADE and DAILY_LIMIT_WITHDRAWAL.
 *
 * Accumulates per-user daily USD volume using a Redis counter bucketed by
 * calendar date (UTC). Key: `risk:daily:{type}:{userId}:{YYYY-MM-DD}`
 */
@Injectable()
export class DailyLimitTradeEvaluator implements RuleEvaluator {
  readonly ruleType = 'DAILY_LIMIT_TRADE';
  private readonly logger = new Logger(DailyLimitTradeEvaluator.name);

  constructor(@Inject('REDIS_CLIENT') private redis: Redis) {}

  async evaluate(rule: RuleRow, ctx: EvaluationContext): Promise<RuleViolation | null> {
    if (!ctx.estimatedUsdValue) {
      this.logger.warn(
        `DAILY_LIMIT_TRADE rule ${rule.id}: no estimatedUsdValue — skipping`,
      );
      return null;
    }

    const params = rule.parameters as DailyLimitParameters;
    const maxDailyUsd = parseFloat(params.maxDailyAmountUsd);
    const tradeUsd = parseFloat(ctx.estimatedUsdValue);

    const today = new Date(ctx.timestamp).toISOString().slice(0, 10); // YYYY-MM-DD UTC
    const key = `risk:daily:trade:${ctx.userId}:${today}`;

    try {
      // INCRBYFLOAT accumulates the USD value (stored as float string)
      const newTotal = await this.redis.incrbyfloat(key, tradeUsd);
      // 25h TTL so day boundary cleanup doesn't leave stale keys
      await this.redis.expire(key, 90_000);

      if (newTotal > maxDailyUsd) {
        return {
          ruleId: rule.id,
          ruleName: rule.name,
          ruleType: rule.rule_type,
          action: rule.action,
          message:
            `Daily trade volume $${newTotal.toFixed(2)} USD exceeds daily limit of ` +
            `$${maxDailyUsd.toLocaleString()} USD for ${today}`,
        };
      }
    } catch (err) {
      this.logger.error(
        `Daily limit Redis failure for rule ${rule.id}: ${(err as Error).message}`,
      );
      // Fail open
    }

    return null;
  }
}

@Injectable()
export class DailyLimitWithdrawalEvaluator implements RuleEvaluator {
  readonly ruleType = 'DAILY_LIMIT_WITHDRAWAL';
  private readonly logger = new Logger(DailyLimitWithdrawalEvaluator.name);

  constructor(@Inject('REDIS_CLIENT') private redis: Redis) {}

  async evaluate(rule: RuleRow, ctx: EvaluationContext): Promise<RuleViolation | null> {
    if (!ctx.estimatedUsdValueWithdrawal) {
      this.logger.warn(
        `DAILY_LIMIT_WITHDRAWAL rule ${rule.id}: no estimatedUsdValueWithdrawal — skipping`,
      );
      return null;
    }

    const params = rule.parameters as DailyLimitParameters;
    const maxDailyUsd = parseFloat(params.maxDailyAmountUsd);
    const withdrawUsd = parseFloat(ctx.estimatedUsdValueWithdrawal);

    const today = new Date(ctx.timestamp).toISOString().slice(0, 10);
    const key = `risk:daily:withdraw:${ctx.userId}:${today}`;

    try {
      const newTotal = await this.redis.incrbyfloat(key, withdrawUsd);
      await this.redis.expire(key, 90_000);

      if (newTotal > maxDailyUsd) {
        return {
          ruleId: rule.id,
          ruleName: rule.name,
          ruleType: rule.rule_type,
          action: rule.action,
          message:
            `Daily withdrawal $${newTotal.toFixed(2)} USD exceeds daily limit of ` +
            `$${maxDailyUsd.toLocaleString()} USD for ${today}`,
        };
      }
    } catch (err) {
      this.logger.error(
        `Daily withdrawal Redis failure: ${(err as Error).message}`,
      );
    }

    return null;
  }
}

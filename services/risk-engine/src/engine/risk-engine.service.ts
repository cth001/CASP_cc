import { Injectable, Logger, Inject } from '@nestjs/common';
import { Pool } from 'pg';
import { Redis } from 'ioredis';
import { RuleEvaluator } from './evaluators/base.evaluator';
import {
  EvaluationContext,
  EvaluationResult,
  RiskOutcome,
  RuleRow,
  RuleViolation,
} from './types';

/** Rules are cached in Redis for this many seconds before re-fetching from DB */
const RULE_CACHE_TTL_SECONDS = 30;
const RULE_CACHE_KEY = 'risk:rules:active';

/**
 * RiskEngineService — the core orchestrator for rule evaluation.
 *
 * Responsibilities:
 *  1. Load active rules from DB (with a short Redis cache to reduce DB pressure)
 *  2. Route each rule to the correct evaluator based on rule_type
 *  3. Aggregate violations and compute the final outcome:
 *       - Any REJECT violation → REJECTED
 *       - Any MANUAL_REVIEW violation (and no REJECT) → MANUAL_REVIEW
 *       - No violations → APPROVED
 *  4. Persist the decision to `risk_decisions` for the audit log
 *
 * Evaluators are injected via the RULE_EVALUATORS token (multi-provider array).
 */
@Injectable()
export class RiskEngineService {
  private readonly logger = new Logger(RiskEngineService.name);

  /** Map of ruleType → evaluator, built once at construction time */
  private readonly evaluatorMap: Map<string, RuleEvaluator>;

  constructor(
    @Inject('DATABASE_POOL') private db: Pool,
    @Inject('REDIS_CLIENT') private redis: Redis,
    @Inject('RULE_EVALUATORS') evaluators: RuleEvaluator[],
  ) {
    this.evaluatorMap = new Map(evaluators.map((e) => [e.ruleType, e]));
    this.logger.log(
      `Registered evaluators: ${[...this.evaluatorMap.keys()].join(', ')}`,
    );
  }

  // ─── Public API ───────────────────────────────────────────────

  /**
   * Evaluate the full active ruleset against the given context.
   * Persists a risk_decisions record and returns the aggregated result.
   */
  async evaluate(ctx: EvaluationContext): Promise<EvaluationResult> {
    const start = Date.now();

    const rules = await this.loadActiveRules();
    const violations: RuleViolation[] = [];

    // Run all applicable rules concurrently — evaluators are independent
    const results = await Promise.allSettled(
      rules
        .filter((r) => this.isRuleApplicable(r, ctx))
        .map((r) => this.runEvaluator(r, ctx)),
    );

    for (const res of results) {
      if (res.status === 'fulfilled' && res.value !== null) {
        violations.push(res.value);
      } else if (res.status === 'rejected') {
        this.logger.error(`Evaluator threw unexpectedly: ${String(res.reason)}`);
      }
    }

    const outcome = this.computeOutcome(violations);
    const durationMs = Date.now() - start;

    // Persist decision asynchronously — never block the caller
    void this.persistDecision(ctx, outcome, violations, rules.length);

    this.logger.log(
      `Risk evaluation ${ctx.referenceType}=${ctx.referenceId} ` +
        `outcome=${outcome} violations=${violations.length} rules=${rules.length} ${durationMs}ms`,
    );

    return {
      outcome,
      violations,
      evaluatedRuleCount: rules.length,
      durationMs,
    };
  }

  // ─── Rule Loading with Redis Cache ────────────────────────────

  /**
   * Load all active rules.
   * Uses a short Redis cache (30s) to avoid a DB round-trip on every RFQ.
   * Cache is busted by RulesService.invalidateCache() after any rule change.
   */
  async loadActiveRules(): Promise<RuleRow[]> {
    try {
      const cached = await this.redis.get(RULE_CACHE_KEY);
      if (cached) {
        return JSON.parse(cached) as RuleRow[];
      }
    } catch (err) {
      this.logger.warn(`Redis rule cache read failed: ${(err as Error).message}`);
    }

    const result = await this.db.query<RuleRow>(
      `SELECT * FROM risk_rules
       WHERE is_active = TRUE AND approved_at IS NOT NULL
       ORDER BY created_at ASC`,
    );
    const rules = result.rows;

    try {
      await this.redis.setex(RULE_CACHE_KEY, RULE_CACHE_TTL_SECONDS, JSON.stringify(rules));
    } catch (err) {
      this.logger.warn(`Redis rule cache write failed: ${(err as Error).message}`);
    }

    return rules;
  }

  /** Invalidate the rule cache — called after any rule CRUD or approval change */
  async invalidateRuleCache(): Promise<void> {
    await this.redis.del(RULE_CACHE_KEY);
    this.logger.log('Rule cache invalidated');
  }

  // ─── Scope Filtering ──────────────────────────────────────────

  /**
   * Rules can be scoped to:
   *  - GLOBAL: always apply
   *  - ASSET_PAIR: apply only if base/quote symbol matches scope_target ("BTC/USDT")
   *  - INSTITUTION: apply only if ctx.institutionId matches scope_target
   */
  private isRuleApplicable(rule: RuleRow, ctx: EvaluationContext): boolean {
    if (rule.scope === 'GLOBAL') return true;

    if (rule.scope === 'ASSET_PAIR') {
      if (ctx.referenceType !== 'RFQ') return false;
      const base = (ctx.baseAssetSymbol ?? '').toUpperCase();
      const quote = (ctx.quoteAssetSymbol ?? '').toUpperCase();
      const target = (rule.scope_target ?? '').toUpperCase();
      return `${base}/${quote}` === target;
    }

    if (rule.scope === 'INSTITUTION') {
      return !!ctx.institutionId && ctx.institutionId === rule.scope_target;
    }

    return true;
  }

  // ─── Evaluator Dispatch ───────────────────────────────────────

  private async runEvaluator(
    rule: RuleRow,
    ctx: EvaluationContext,
  ): Promise<RuleViolation | null> {
    const evaluator = this.evaluatorMap.get(rule.rule_type);
    if (!evaluator) {
      this.logger.warn(
        `No evaluator registered for rule_type=${rule.rule_type} (rule ${rule.id} "${rule.name}")`,
      );
      return null;
    }
    return evaluator.evaluate(rule, ctx);
  }

  // ─── Outcome Aggregation ──────────────────────────────────────

  private computeOutcome(violations: RuleViolation[]): RiskOutcome {
    if (violations.some((v) => v.action === 'REJECT')) return 'REJECTED';
    if (violations.some((v) => v.action === 'MANUAL_REVIEW')) return 'MANUAL_REVIEW';
    return 'APPROVED';
  }

  // ─── Decision Persistence ─────────────────────────────────────

  private async persistDecision(
    ctx: EvaluationContext,
    outcome: RiskOutcome,
    violations: RuleViolation[],
    evaluatedRuleCount: number,
  ): Promise<void> {
    try {
      await this.db.query(
        `INSERT INTO risk_decisions
           (reference_type, reference_id, user_id, outcome, triggered_rules, evaluation_context)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          ctx.referenceType,
          ctx.referenceId,
          ctx.userId,
          outcome,
          JSON.stringify(
            violations.map((v) => ({
              ruleId: v.ruleId,
              ruleName: v.ruleName,
              ruleType: v.ruleType,
              action: v.action,
              message: v.message,
            })),
          ),
          JSON.stringify({ ...ctx, _evaluatedRuleCount: evaluatedRuleCount }),
        ],
      );
    } catch (err) {
      // Never crash the caller — decision persistence failure is logged and
      // monitored via alerts, but the outcome has already been published to Kafka.
      this.logger.error(
        `Failed to persist risk_decision for ${ctx.referenceType}=${ctx.referenceId}: ` +
          `${(err as Error).message}`,
      );
    }
  }
}

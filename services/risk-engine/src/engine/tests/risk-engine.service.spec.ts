import { Test, TestingModule } from '@nestjs/testing';
import { RiskEngineService } from '../risk-engine.service';
import { EvaluationContext, RuleRow, RuleViolation } from '../types';
import { RuleEvaluator } from '../evaluators/base.evaluator';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeRule(overrides: Partial<RuleRow> = {}): RuleRow {
  return {
    id: 'rule-uuid-1',
    name: 'Test Rule',
    description: null,
    rule_type: 'VELOCITY_TRADE',
    parameters: { maxCount: 5, windowSeconds: 3600 },
    scope: 'GLOBAL',
    scope_target: null,
    action: 'REJECT',
    is_active: true,
    version: 1,
    approved_by: 'admin-uuid',
    approved_at: new Date().toISOString(),
    created_by: 'creator-uuid',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function makeCtx(overrides: Partial<EvaluationContext> = {}): EvaluationContext {
  return {
    referenceType: 'RFQ',
    referenceId: 'rfq-uuid-1',
    userId: 'user-uuid-1',
    baseAssetSymbol: 'BTC',
    quoteAssetSymbol: 'USDT',
    side: 'SELL',
    baseAmount: '1',
    quoteAmount: '65000',
    estimatedUsdValue: '65000',
    kybLevel: 2,
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

// ─── Test Suite ───────────────────────────────────────────────────────────────

describe('RiskEngineService', () => {
  let service: RiskEngineService;

  const mockDb = { query: jest.fn() };
  const mockRedis = { get: jest.fn(), setex: jest.fn(), del: jest.fn() };

  // Mock evaluators: one that always passes, one that always rejects, one that flags manual review
  const passingEvaluator: RuleEvaluator = {
    ruleType: 'VELOCITY_TRADE',
    evaluate: jest.fn().mockResolvedValue(null),
  };
  const rejectingEvaluator: RuleEvaluator = {
    ruleType: 'AMOUNT_LIMIT_TRADE',
    evaluate: jest.fn().mockResolvedValue({
      ruleId: 'rule-2',
      ruleName: 'Max Trade',
      ruleType: 'AMOUNT_LIMIT_TRADE',
      action: 'REJECT',
      message: 'Trade exceeds limit',
    } satisfies RuleViolation),
  };
  const manualReviewEvaluator: RuleEvaluator = {
    ruleType: 'KYB_LEVEL_REQUIRED',
    evaluate: jest.fn().mockResolvedValue({
      ruleId: 'rule-3',
      ruleName: 'KYB Check',
      ruleType: 'KYB_LEVEL_REQUIRED',
      action: 'MANUAL_REVIEW',
      message: 'KYB level insufficient',
    } satisfies RuleViolation),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RiskEngineService,
        { provide: 'DATABASE_POOL', useValue: mockDb },
        { provide: 'REDIS_CLIENT', useValue: mockRedis },
        {
          provide: 'RULE_EVALUATORS',
          useValue: [passingEvaluator, rejectingEvaluator, manualReviewEvaluator],
        },
      ],
    }).compile();

    service = module.get<RiskEngineService>(RiskEngineService);
    jest.clearAllMocks();
    mockRedis.get.mockResolvedValue(null);
    mockRedis.setex.mockResolvedValue('OK');
    mockDb.query
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // loadActiveRules
      .mockResolvedValue({ rows: [], rowCount: 0 });    // persistDecision
  });

  // ─── evaluate() — outcome aggregation ────────────────────────

  describe('evaluate()', () => {
    it('returns APPROVED when no rules are active', async () => {
      // loadActiveRules returns empty
      mockDb.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });

      const result = await service.evaluate(makeCtx());

      expect(result.outcome).toBe('APPROVED');
      expect(result.violations).toHaveLength(0);
      expect(result.evaluatedRuleCount).toBe(0);
    });

    it('returns APPROVED when all applicable rules pass', async () => {
      const rules = [makeRule({ rule_type: 'VELOCITY_TRADE' })];
      mockDb.query.mockResolvedValueOnce({ rows: rules, rowCount: 1 });
      (passingEvaluator.evaluate as jest.Mock).mockResolvedValueOnce(null);

      const result = await service.evaluate(makeCtx());

      expect(result.outcome).toBe('APPROVED');
      expect(result.violations).toHaveLength(0);
    });

    it('returns REJECTED when at least one REJECT violation fires', async () => {
      const rules = [
        makeRule({ id: 'r1', rule_type: 'VELOCITY_TRADE' }),
        makeRule({ id: 'r2', rule_type: 'AMOUNT_LIMIT_TRADE' }),
      ];
      mockDb.query.mockResolvedValueOnce({ rows: rules, rowCount: 2 });
      (passingEvaluator.evaluate as jest.Mock).mockResolvedValueOnce(null);
      (rejectingEvaluator.evaluate as jest.Mock).mockResolvedValueOnce({
        ruleId: 'r2', ruleName: 'Max Trade', ruleType: 'AMOUNT_LIMIT_TRADE',
        action: 'REJECT', message: 'Exceeds limit',
      });

      const result = await service.evaluate(makeCtx());

      expect(result.outcome).toBe('REJECTED');
      expect(result.violations).toHaveLength(1);
      expect(result.violations[0].action).toBe('REJECT');
    });

    it('returns MANUAL_REVIEW when only MANUAL_REVIEW violations fire', async () => {
      const rules = [makeRule({ id: 'r3', rule_type: 'KYB_LEVEL_REQUIRED' })];
      mockDb.query.mockResolvedValueOnce({ rows: rules, rowCount: 1 });
      (manualReviewEvaluator.evaluate as jest.Mock).mockResolvedValueOnce({
        ruleId: 'r3', ruleName: 'KYB', ruleType: 'KYB_LEVEL_REQUIRED',
        action: 'MANUAL_REVIEW', message: 'KYB insufficient',
      });

      const result = await service.evaluate(makeCtx());

      expect(result.outcome).toBe('MANUAL_REVIEW');
      expect(result.violations[0].action).toBe('MANUAL_REVIEW');
    });

    it('REJECTED takes priority over MANUAL_REVIEW', async () => {
      const rules = [
        makeRule({ id: 'r2', rule_type: 'AMOUNT_LIMIT_TRADE' }),
        makeRule({ id: 'r3', rule_type: 'KYB_LEVEL_REQUIRED' }),
      ];
      mockDb.query.mockResolvedValueOnce({ rows: rules, rowCount: 2 });
      (rejectingEvaluator.evaluate as jest.Mock).mockResolvedValueOnce({
        ruleId: 'r2', ruleName: 'Max Trade', ruleType: 'AMOUNT_LIMIT_TRADE',
        action: 'REJECT', message: 'Exceeds limit',
      });
      (manualReviewEvaluator.evaluate as jest.Mock).mockResolvedValueOnce({
        ruleId: 'r3', ruleName: 'KYB', ruleType: 'KYB_LEVEL_REQUIRED',
        action: 'MANUAL_REVIEW', message: 'KYB insufficient',
      });

      const result = await service.evaluate(makeCtx());
      expect(result.outcome).toBe('REJECTED');
      expect(result.violations).toHaveLength(2);
    });

    it('persists a decision to the DB asynchronously', async () => {
      mockDb.query.mockResolvedValueOnce({ rows: [], rowCount: 0 }); // loadActiveRules

      await service.evaluate(makeCtx());

      // Allow microtasks to flush (persistDecision is fire-and-forget)
      await new Promise((r) => setTimeout(r, 10));
      // The second call is INSERT INTO risk_decisions
      expect(mockDb.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO risk_decisions'),
        expect.any(Array),
      );
    });

    it('returns durationMs', async () => {
      mockDb.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });
      const result = await service.evaluate(makeCtx());
      expect(typeof result.durationMs).toBe('number');
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });
  });

  // ─── loadActiveRules() — caching ─────────────────────────────

  describe('loadActiveRules()', () => {
    it('returns rules from Redis cache when available', async () => {
      const cached = [makeRule()];
      mockRedis.get.mockResolvedValueOnce(JSON.stringify(cached));

      const rules = await service.loadActiveRules();

      expect(rules).toHaveLength(1);
      expect(mockDb.query).not.toHaveBeenCalled(); // DB not hit
    });

    it('falls back to DB when cache miss', async () => {
      mockRedis.get.mockResolvedValueOnce(null);
      mockDb.query.mockResolvedValueOnce({ rows: [makeRule()], rowCount: 1 });

      const rules = await service.loadActiveRules();

      expect(rules).toHaveLength(1);
      expect(mockDb.query).toHaveBeenCalledWith(
        expect.stringContaining('SELECT * FROM risk_rules'),
      );
      // Should write back to cache
      expect(mockRedis.setex).toHaveBeenCalled();
    });

    it('still loads from DB when Redis read fails', async () => {
      mockRedis.get.mockRejectedValueOnce(new Error('Redis timeout'));
      mockDb.query.mockResolvedValueOnce({ rows: [makeRule()], rowCount: 1 });

      const rules = await service.loadActiveRules();
      expect(rules).toHaveLength(1);
    });
  });

  // ─── isRuleApplicable() — scope filtering ─────────────────────

  describe('scope filtering', () => {
    it('GLOBAL rules apply to all contexts', async () => {
      const rules = [makeRule({ scope: 'GLOBAL', rule_type: 'VELOCITY_TRADE' })];
      mockDb.query.mockResolvedValueOnce({ rows: rules, rowCount: 1 });
      (passingEvaluator.evaluate as jest.Mock).mockResolvedValueOnce(null);

      await service.evaluate(makeCtx());
      expect(passingEvaluator.evaluate).toHaveBeenCalled();
    });

    it('ASSET_PAIR rules only apply when base/quote matches scope_target', async () => {
      const rules = [
        makeRule({
          scope: 'ASSET_PAIR',
          scope_target: 'ETH/USDT',
          rule_type: 'AMOUNT_LIMIT_TRADE',
        }),
      ];
      mockDb.query.mockResolvedValueOnce({ rows: rules, rowCount: 1 });

      // BTC/USDT context — rule should NOT apply
      await service.evaluate(makeCtx({ baseAssetSymbol: 'BTC', quoteAssetSymbol: 'USDT' }));
      expect(rejectingEvaluator.evaluate).not.toHaveBeenCalled();
    });

    it('ASSET_PAIR rule fires when pair matches', async () => {
      const rules = [
        makeRule({
          scope: 'ASSET_PAIR',
          scope_target: 'BTC/USDT',
          rule_type: 'AMOUNT_LIMIT_TRADE',
        }),
      ];
      mockDb.query.mockResolvedValueOnce({ rows: rules, rowCount: 1 });
      (rejectingEvaluator.evaluate as jest.Mock).mockResolvedValueOnce(null);

      await service.evaluate(makeCtx({ baseAssetSymbol: 'BTC', quoteAssetSymbol: 'USDT' }));
      expect(rejectingEvaluator.evaluate).toHaveBeenCalled();
    });

    it('INSTITUTION rules only apply when institutionId matches', async () => {
      const rules = [
        makeRule({
          scope: 'INSTITUTION',
          scope_target: 'inst-uuid-A',
          rule_type: 'VELOCITY_TRADE',
        }),
      ];
      mockDb.query.mockResolvedValueOnce({ rows: rules, rowCount: 1 });

      // Different institution — rule should NOT apply
      await service.evaluate(makeCtx({ institutionId: 'inst-uuid-B' }));
      expect(passingEvaluator.evaluate).not.toHaveBeenCalled();
    });
  });

  // ─── invalidateRuleCache() ────────────────────────────────────

  describe('invalidateRuleCache()', () => {
    it('deletes the Redis cache key', async () => {
      mockRedis.del.mockResolvedValueOnce(1);
      await service.invalidateRuleCache();
      expect(mockRedis.del).toHaveBeenCalledWith('risk:rules:active');
    });
  });
});

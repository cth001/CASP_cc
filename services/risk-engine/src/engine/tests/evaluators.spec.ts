import { AssetRestrictionEvaluator } from '../evaluators/asset-restriction.evaluator';
import { KybLevelEvaluator } from '../evaluators/kyb-level.evaluator';
import { AmountLimitTradeEvaluator, AmountLimitWithdrawalEvaluator, DailyLimitTradeEvaluator } from '../evaluators/amount-limit.evaluator';
import { VelocityTradeEvaluator } from '../evaluators/velocity.evaluator';
import { EvaluationContext, RuleRow } from '../types';

function makeRule(overrides: Partial<RuleRow> = {}): RuleRow {
  return {
    id: 'rule-1',
    name: 'Test',
    description: null,
    rule_type: 'VELOCITY_TRADE',
    parameters: {},
    scope: 'GLOBAL',
    scope_target: null,
    action: 'REJECT',
    is_active: true,
    version: 1,
    approved_by: null,
    approved_at: new Date().toISOString(),
    created_by: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function makeCtx(overrides: Partial<EvaluationContext> = {}): EvaluationContext {
  return {
    referenceType: 'RFQ',
    referenceId: 'rfq-1',
    userId: 'user-1',
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

// ─── AssetRestrictionEvaluator ────────────────────────────────────────────────

describe('AssetRestrictionEvaluator', () => {
  const evaluator = new AssetRestrictionEvaluator();

  it('fires when base asset is on the deny list', async () => {
    const rule = makeRule({
      rule_type: 'ASSET_RESTRICTION',
      parameters: { blockedBaseAssets: ['SHIB', 'DOGE'] },
    });
    const ctx = makeCtx({ baseAssetSymbol: 'SHIB', quoteAssetSymbol: 'USDT' });

    const violation = await evaluator.evaluate(rule, ctx);

    expect(violation).not.toBeNull();
    expect(violation!.message).toContain('SHIB');
  });

  it('fires when pair is on the deny list (case-insensitive)', async () => {
    const rule = makeRule({
      rule_type: 'ASSET_RESTRICTION',
      parameters: { blockedPairs: ['btc/usdt'] },
    });
    const ctx = makeCtx({ baseAssetSymbol: 'BTC', quoteAssetSymbol: 'USDT' });

    const violation = await evaluator.evaluate(rule, ctx);

    expect(violation).not.toBeNull();
    expect(violation!.message).toContain('BTC/USDT');
  });

  it('passes when assets are not restricted', async () => {
    const rule = makeRule({
      rule_type: 'ASSET_RESTRICTION',
      parameters: { blockedBaseAssets: ['SHIB'] },
    });
    const ctx = makeCtx({ baseAssetSymbol: 'BTC', quoteAssetSymbol: 'USDT' });

    expect(await evaluator.evaluate(rule, ctx)).toBeNull();
  });

  it('is skipped for WITHDRAWAL context', async () => {
    const rule = makeRule({
      rule_type: 'ASSET_RESTRICTION',
      parameters: { blockedBaseAssets: ['BTC'] },
    });
    const ctx = makeCtx({ referenceType: 'WITHDRAWAL', assetSymbol: 'BTC' });

    expect(await evaluator.evaluate(rule, ctx)).toBeNull();
  });
});

// ─── KybLevelEvaluator ────────────────────────────────────────────────────────

describe('KybLevelEvaluator', () => {
  const evaluator = new KybLevelEvaluator();

  it('fires when user level is below minimum', async () => {
    const rule = makeRule({
      rule_type: 'KYB_LEVEL_REQUIRED',
      parameters: { minLevel: 2 },
    });
    const ctx = makeCtx({ kybLevel: 1 }); // below required 2

    const violation = await evaluator.evaluate(rule, ctx);

    expect(violation).not.toBeNull();
    expect(violation!.message).toContain('Basic');
    expect(violation!.message).toContain('Enhanced');
  });

  it('passes when user level meets the minimum', async () => {
    const rule = makeRule({
      rule_type: 'KYB_LEVEL_REQUIRED',
      parameters: { minLevel: 2 },
    });
    const ctx = makeCtx({ kybLevel: 2 });

    expect(await evaluator.evaluate(rule, ctx)).toBeNull();
  });

  it('passes when user level exceeds the minimum', async () => {
    const rule = makeRule({
      rule_type: 'KYB_LEVEL_REQUIRED',
      parameters: { minLevel: 1 },
    });
    const ctx = makeCtx({ kybLevel: 3 });

    expect(await evaluator.evaluate(rule, ctx)).toBeNull();
  });

  it('treats missing kybLevel as level 0 (always fails for any minLevel)', async () => {
    const rule = makeRule({
      rule_type: 'KYB_LEVEL_REQUIRED',
      parameters: { minLevel: 1 },
    });
    const ctx = makeCtx({ kybLevel: undefined });

    const violation = await evaluator.evaluate(rule, ctx);
    expect(violation).not.toBeNull();
  });
});

// ─── AmountLimitTradeEvaluator ────────────────────────────────────────────────

describe('AmountLimitTradeEvaluator', () => {
  const evaluator = new AmountLimitTradeEvaluator();

  it('fires when trade exceeds the USD limit', async () => {
    const rule = makeRule({
      rule_type: 'AMOUNT_LIMIT_TRADE',
      parameters: { maxAmountUsd: '100000' },
    });
    const ctx = makeCtx({ estimatedUsdValue: '150000.00' });

    const violation = await evaluator.evaluate(rule, ctx);

    expect(violation).not.toBeNull();
    expect(violation!.message).toContain('150000');
    expect(violation!.message).toContain('100000');
  });

  it('passes when trade is at the exact limit', async () => {
    const rule = makeRule({
      rule_type: 'AMOUNT_LIMIT_TRADE',
      parameters: { maxAmountUsd: '100000' },
    });
    const ctx = makeCtx({ estimatedUsdValue: '100000.00' });

    expect(await evaluator.evaluate(rule, ctx)).toBeNull();
  });

  it('passes (fail-open) when no estimatedUsdValue', async () => {
    const rule = makeRule({
      rule_type: 'AMOUNT_LIMIT_TRADE',
      parameters: { maxAmountUsd: '100000' },
    });
    const ctx = makeCtx({ estimatedUsdValue: undefined });

    // Without USD value we cannot evaluate — fail open
    expect(await evaluator.evaluate(rule, ctx)).toBeNull();
  });
});

// ─── AmountLimitWithdrawalEvaluator ──────────────────────────────────────────

describe('AmountLimitWithdrawalEvaluator', () => {
  const evaluator = new AmountLimitWithdrawalEvaluator();

  it('fires when withdrawal exceeds the USD limit', async () => {
    const rule = makeRule({
      rule_type: 'AMOUNT_LIMIT_WITHDRAWAL',
      parameters: { maxAmountUsd: '50000' },
    });
    const ctx = makeCtx({
      referenceType: 'WITHDRAWAL',
      estimatedUsdValueWithdrawal: '75000',
    });

    const violation = await evaluator.evaluate(rule, ctx);
    expect(violation).not.toBeNull();
    expect(violation!.action).toBe('REJECT');
  });

  it('passes when withdrawal is within limit', async () => {
    const rule = makeRule({
      rule_type: 'AMOUNT_LIMIT_WITHDRAWAL',
      parameters: { maxAmountUsd: '50000' },
    });
    const ctx = makeCtx({
      referenceType: 'WITHDRAWAL',
      estimatedUsdValueWithdrawal: '25000',
    });

    expect(await evaluator.evaluate(rule, ctx)).toBeNull();
  });
});

// ─── VelocityTradeEvaluator ───────────────────────────────────────────────────

describe('VelocityTradeEvaluator', () => {
  const makeRedis = (currentCount: number) => ({
    incr: jest.fn().mockResolvedValue(currentCount),
    expire: jest.fn().mockResolvedValue(1),
  });

  it('fires when count exceeds maxCount', async () => {
    const redis = makeRedis(11); // limit is 10
    const evaluator = new VelocityTradeEvaluator(redis as never);

    const rule = makeRule({
      rule_type: 'VELOCITY_TRADE',
      parameters: { maxCount: 10, windowSeconds: 3600 },
    });

    const violation = await evaluator.evaluate(rule, makeCtx({ userId: 'user-1' }));
    expect(violation).not.toBeNull();
    expect(violation!.message).toContain('11');
    expect(violation!.message).toContain('10');
  });

  it('passes when count is at the limit', async () => {
    const redis = makeRedis(10);
    const evaluator = new VelocityTradeEvaluator(redis as never);

    const rule = makeRule({
      rule_type: 'VELOCITY_TRADE',
      parameters: { maxCount: 10, windowSeconds: 3600 },
    });

    expect(await evaluator.evaluate(rule, makeCtx())).toBeNull();
  });

  it('fails open (returns null) when Redis throws', async () => {
    const redis = {
      incr: jest.fn().mockRejectedValue(new Error('Redis down')),
      expire: jest.fn(),
    };
    const evaluator = new VelocityTradeEvaluator(redis as never);

    const rule = makeRule({
      rule_type: 'VELOCITY_TRADE',
      parameters: { maxCount: 1, windowSeconds: 3600 },
    });

    // Should not throw — fail open
    expect(await evaluator.evaluate(rule, makeCtx())).toBeNull();
  });
});

// ─── DailyLimitTradeEvaluator ─────────────────────────────────────────────────

describe('DailyLimitTradeEvaluator', () => {
  it('fires when daily cumulative USD exceeds the limit', async () => {
    // Simulate Redis returning 150000 after INCRBYFLOAT
    const redis = {
      incrbyfloat: jest.fn().mockResolvedValue(150000),
      expire: jest.fn().mockResolvedValue(1),
    };
    const evaluator = new DailyLimitTradeEvaluator(redis as never);

    const rule = makeRule({
      rule_type: 'DAILY_LIMIT_TRADE',
      parameters: { maxDailyAmountUsd: '100000' },
    });

    const ctx = makeCtx({ estimatedUsdValue: '50000' });
    const violation = await evaluator.evaluate(rule, ctx);

    expect(violation).not.toBeNull();
    expect(violation!.message).toContain('150000.00');
  });

  it('passes when daily cumulative is within limit', async () => {
    const redis = {
      incrbyfloat: jest.fn().mockResolvedValue(75000),
      expire: jest.fn().mockResolvedValue(1),
    };
    const evaluator = new DailyLimitTradeEvaluator(redis as never);

    const rule = makeRule({
      rule_type: 'DAILY_LIMIT_TRADE',
      parameters: { maxDailyAmountUsd: '100000' },
    });

    expect(await evaluator.evaluate(rule, makeCtx({ estimatedUsdValue: '25000' }))).toBeNull();
  });
});

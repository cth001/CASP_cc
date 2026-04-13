/**
 * Core types shared across the risk engine.
 */

// ─── Rule Types ───────────────────────────────────────────────────────────────

/** Every supported rule classification */
export type RuleType =
  | 'VELOCITY_TRADE'         // Max N trades per user per time window
  | 'VELOCITY_WITHDRAWAL'    // Max N withdrawals per user per time window
  | 'AMOUNT_LIMIT_TRADE'     // Max single-trade notional (in quote asset)
  | 'AMOUNT_LIMIT_WITHDRAWAL'// Max single-withdrawal amount
  | 'DAILY_LIMIT_TRADE'      // Max total trade volume per user per calendar day
  | 'DAILY_LIMIT_WITHDRAWAL' // Max total withdrawal per user per calendar day
  | 'ASSET_RESTRICTION'      // Block specific base/quote asset symbols
  | 'KYB_LEVEL_REQUIRED';    // Require minimum KYB tier for trade/withdrawal

/** Outcome when a rule fires */
export type RuleAction = 'REJECT' | 'MANUAL_REVIEW';

/** Overall decision for an evaluation pass */
export type RiskOutcome = 'APPROVED' | 'REJECTED' | 'MANUAL_REVIEW';

/** Reference types that can be evaluated */
export type ReferenceType = 'RFQ' | 'WITHDRAWAL';

// ─── Rule Row (from DB) ───────────────────────────────────────────────────────

export interface RuleRow {
  id: string;
  name: string;
  description: string | null;
  rule_type: RuleType;
  parameters: Record<string, unknown>;  // JSONB
  scope: 'GLOBAL' | 'ASSET_PAIR' | 'INSTITUTION';
  scope_target: string | null;
  action: RuleAction;
  is_active: boolean;
  version: number;
  approved_by: string | null;
  approved_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

// ─── Evaluation Context ───────────────────────────────────────────────────────

/**
 * Everything the engine needs to evaluate a single RFQ or withdrawal.
 * Populated by the Kafka consumer from the incoming event payload.
 */
export interface EvaluationContext {
  referenceType: ReferenceType;
  referenceId: string;
  userId: string;
  institutionId?: string | null;

  // Trade-specific fields (present when referenceType === 'RFQ')
  baseAssetSymbol?: string;
  quoteAssetSymbol?: string;
  side?: 'BUY' | 'SELL';
  baseAmount?: string;
  quoteAmount?: string;           // notional value in quote currency
  estimatedUsdValue?: string;     // filled by engine from config pricing

  // Withdrawal-specific fields (present when referenceType === 'WITHDRAWAL')
  assetSymbol?: string;
  withdrawalAmount?: string;
  estimatedUsdValueWithdrawal?: string;

  // User context
  kybLevel?: number;              // 0=none, 1=basic, 2=enhanced, 3=institutional
  accountCreatedAt?: string;      // ISO timestamp — used for account-age rules

  // Timestamp of the event (for deterministic replay in tests)
  timestamp: string;
}

// ─── Rule Evaluation Result ───────────────────────────────────────────────────

export interface RuleViolation {
  ruleId: string;
  ruleName: string;
  ruleType: RuleType;
  action: RuleAction;
  message: string;
}

export interface EvaluationResult {
  outcome: RiskOutcome;
  violations: RuleViolation[];
  evaluatedRuleCount: number;
  durationMs: number;
}

// ─── Velocity Window ─────────────────────────────────────────────────────────

export interface VelocityParameters {
  maxCount: number;
  windowSeconds: number;
}

export interface AmountLimitParameters {
  maxAmountUsd: string;
}

export interface DailyLimitParameters {
  maxDailyAmountUsd: string;
}

export interface AssetRestrictionParameters {
  blockedBaseAssets?: string[];   // e.g. ['SHIB','DOGE']
  blockedQuoteAssets?: string[];
  blockedPairs?: string[];        // e.g. ['BTC/USDT']
}

export interface KybLevelParameters {
  minLevel: number;               // 1, 2 or 3
}

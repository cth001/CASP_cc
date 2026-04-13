import { Injectable } from '@nestjs/common';
import { RuleEvaluator } from './base.evaluator';
import {
  EvaluationContext,
  RuleRow,
  RuleViolation,
  AssetRestrictionParameters,
} from '../types';

/**
 * AssetRestrictionEvaluator — ASSET_RESTRICTION rule type.
 *
 * Blocks trades where the base or quote asset symbol appears on a deny-list,
 * or where the specific pair (e.g. "BTC/USDT") is blocked.
 *
 * Symbols are compared case-insensitively so that "shib" and "SHIB" both match.
 *
 * parameters shape:
 *   {
 *     blockedBaseAssets?: string[];   // e.g. ["SHIB","DOGE","PEPE"]
 *     blockedQuoteAssets?: string[];  // rarely needed but available
 *     blockedPairs?: string[];        // e.g. ["BTC/USDT"] — exact base/quote pair
 *   }
 */
@Injectable()
export class AssetRestrictionEvaluator implements RuleEvaluator {
  readonly ruleType = 'ASSET_RESTRICTION';

  async evaluate(rule: RuleRow, ctx: EvaluationContext): Promise<RuleViolation | null> {
    // Only applicable to RFQ evaluations
    if (ctx.referenceType !== 'RFQ') return null;

    const params = rule.parameters as AssetRestrictionParameters;
    const base = (ctx.baseAssetSymbol ?? '').toUpperCase();
    const quote = (ctx.quoteAssetSymbol ?? '').toUpperCase();

    const blockedBase = (params.blockedBaseAssets ?? []).map((s) => s.toUpperCase());
    const blockedQuote = (params.blockedQuoteAssets ?? []).map((s) => s.toUpperCase());
    const blockedPairs = (params.blockedPairs ?? []).map((p) => p.toUpperCase());

    if (base && blockedBase.includes(base)) {
      return {
        ruleId: rule.id,
        ruleName: rule.name,
        ruleType: rule.rule_type,
        action: rule.action,
        message: `Base asset ${base} is restricted for trading`,
      };
    }

    if (quote && blockedQuote.includes(quote)) {
      return {
        ruleId: rule.id,
        ruleName: rule.name,
        ruleType: rule.rule_type,
        action: rule.action,
        message: `Quote asset ${quote} is restricted for trading`,
      };
    }

    if (base && quote) {
      const pair = `${base}/${quote}`;
      if (blockedPairs.includes(pair)) {
        return {
          ruleId: rule.id,
          ruleName: rule.name,
          ruleType: rule.rule_type,
          action: rule.action,
          message: `Trading pair ${pair} is restricted`,
        };
      }
    }

    return null;
  }
}

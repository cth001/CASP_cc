import { Injectable } from '@nestjs/common';
import { RuleEvaluator } from './base.evaluator';
import {
  EvaluationContext,
  RuleRow,
  RuleViolation,
  KybLevelParameters,
} from '../types';

/**
 * KybLevelEvaluator — KYB_LEVEL_REQUIRED rule type.
 *
 * Enforces a minimum KYB (Know Your Business) tier for trades or withdrawals.
 * KYB levels:
 *   0 = No KYC/KYB completed
 *   1 = Basic identity verified
 *   2 = Enhanced due diligence
 *   3 = Institutional / full KYB
 *
 * The user's current kybLevel is supplied on the evaluation context by the
 * Kafka consumer, which fetches it from the IAM service (or from the event
 * payload if the IAM service includes it).
 *
 * parameters shape: { "minLevel": 2 }
 */
@Injectable()
export class KybLevelEvaluator implements RuleEvaluator {
  readonly ruleType = 'KYB_LEVEL_REQUIRED';

  private static readonly LEVEL_LABELS: Record<number, string> = {
    0: 'None',
    1: 'Basic',
    2: 'Enhanced',
    3: 'Institutional',
  };

  async evaluate(rule: RuleRow, ctx: EvaluationContext): Promise<RuleViolation | null> {
    const params = rule.parameters as KybLevelParameters;
    const { minLevel } = params;

    // If kybLevel is not provided on context, treat as level 0
    const userLevel = ctx.kybLevel ?? 0;

    if (userLevel < minLevel) {
      const userLabel = KybLevelEvaluator.LEVEL_LABELS[userLevel] ?? `Level ${userLevel}`;
      const reqLabel = KybLevelEvaluator.LEVEL_LABELS[minLevel] ?? `Level ${minLevel}`;
      return {
        ruleId: rule.id,
        ruleName: rule.name,
        ruleType: rule.rule_type,
        action: rule.action,
        message:
          `User KYB level (${userLabel}) is below the required level (${reqLabel}) ` +
          `for this operation`,
      };
    }

    return null;
  }
}

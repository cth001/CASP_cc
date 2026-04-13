import { EvaluationContext, RuleRow, RuleViolation } from '../types';

/**
 * Interface every rule evaluator must implement.
 * Each evaluator handles one RuleType.
 */
export interface RuleEvaluator {
  /** The RuleType this evaluator handles */
  readonly ruleType: string;

  /**
   * Evaluate a single rule against the provided context.
   * Returns a RuleViolation if the rule fires, or null if the rule passes.
   */
  evaluate(rule: RuleRow, ctx: EvaluationContext): Promise<RuleViolation | null>;
}

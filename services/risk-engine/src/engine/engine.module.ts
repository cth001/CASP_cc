import { Module } from '@nestjs/common';
import { RiskEngineService } from './risk-engine.service';
import { VelocityTradeEvaluator, VelocityWithdrawalEvaluator } from './evaluators/velocity.evaluator';
import { AmountLimitTradeEvaluator, AmountLimitWithdrawalEvaluator, DailyLimitTradeEvaluator, DailyLimitWithdrawalEvaluator } from './evaluators/amount-limit.evaluator';
import { AssetRestrictionEvaluator } from './evaluators/asset-restriction.evaluator';
import { KybLevelEvaluator } from './evaluators/kyb-level.evaluator';

const EVALUATOR_CLASSES = [
  VelocityTradeEvaluator,
  VelocityWithdrawalEvaluator,
  AmountLimitTradeEvaluator,
  AmountLimitWithdrawalEvaluator,
  DailyLimitTradeEvaluator,
  DailyLimitWithdrawalEvaluator,
  AssetRestrictionEvaluator,
  KybLevelEvaluator,
];

@Module({
  providers: [
    // Register each evaluator as a named provider so NestJS DI resolves them
    ...EVALUATOR_CLASSES,
    // Multi-provider array injected as RULE_EVALUATORS into RiskEngineService
    {
      provide: 'RULE_EVALUATORS',
      useFactory: (
        vt: VelocityTradeEvaluator,
        vw: VelocityWithdrawalEvaluator,
        alt: AmountLimitTradeEvaluator,
        alw: AmountLimitWithdrawalEvaluator,
        dlt: DailyLimitTradeEvaluator,
        dlw: DailyLimitWithdrawalEvaluator,
        ar: AssetRestrictionEvaluator,
        kyb: KybLevelEvaluator,
      ) => [vt, vw, alt, alw, dlt, dlw, ar, kyb],
      inject: EVALUATOR_CLASSES,
    },
    RiskEngineService,
  ],
  exports: [RiskEngineService],
})
export class EngineModule {}

import { Module } from '@nestjs/common';
import { LP_PROVIDER } from '../common/lp-provider.interface';
import { SimulatedLpProvider } from './simulated/simulated-lp.provider';
import { LpRouterService } from './lp-router.service';

/**
 * ProvidersModule — selects which LP implementation to inject.
 *
 * The LP_PROVIDER token is bound to a concrete implementation based on the
 * LP_PROVIDER_NAME environment variable. Currently only 'SIMULATED' is supported.
 * Adding a new LP requires:
 *   1. Implement LpProvider interface
 *   2. Add a case in the factory below
 *   3. Set LP_PROVIDER_NAME=<NEW_LP> in env
 */
@Module({
  providers: [
    {
      provide: LP_PROVIDER,
      useClass: SimulatedLpProvider,
      // Future: factory that reads LP_PROVIDER_NAME and returns appropriate class
    },
    LpRouterService,
  ],
  exports: [LpRouterService],
})
export class ProvidersModule {}

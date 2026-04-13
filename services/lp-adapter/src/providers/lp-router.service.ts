import { Injectable, Inject, Logger, OnModuleInit } from '@nestjs/common';
import {
  LP_PROVIDER,
  LpProvider,
  LpSubmitParams,
  LpSubmitResult,
  LpFillCallback,
} from '../common/lp-provider.interface';

/**
 * LpRouterService — Single-LP Router (MVP)
 *
 * Sprint 1.3 scope: one LP configured globally via LP_PROVIDER_NAME env var.
 * All incoming EXECUTION_SUBMITTED events are routed to this single provider.
 *
 * Future expansion (Sprint 2+):
 * - Multi-LP selection based on asset pair, size, latency, or spread
 * - Smart order routing with best-price discovery across multiple LPs
 * - Circuit breaker per LP (auto-failover on repeated fill failures)
 *
 * The router is deliberately thin: it only selects the provider and delegates.
 * Business logic (fill accumulation, state transitions, Kafka publishing) lives
 * in ExecutionService, keeping this class easy to extend.
 */
@Injectable()
export class LpRouterService implements OnModuleInit {
  private readonly logger = new Logger(LpRouterService.name);

  constructor(@Inject(LP_PROVIDER) private readonly provider: LpProvider) {}

  onModuleInit(): void {
    this.logger.log(`LP Router initialised — active provider: ${this.provider.name}`);
  }

  get activeProviderName(): string {
    return this.provider.name;
  }

  /**
   * Register the fill callback on the underlying provider.
   * Called once by ExecutionService during module initialisation.
   */
  registerFillCallback(cb: LpFillCallback): void {
    this.provider.registerFillCallback(cb);
  }

  /**
   * Route an order to the currently active LP.
   * Returns the LP-assigned order ID immediately; fills arrive asynchronously.
   */
  async submitOrder(params: LpSubmitParams): Promise<LpSubmitResult> {
    this.logger.log(
      `Routing orderId=${params.orderId} to LP=${this.provider.name}`,
    );
    return this.provider.submitOrder(params);
  }
}

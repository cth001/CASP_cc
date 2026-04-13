import { Injectable, Logger } from '@nestjs/common';
import { v4 as uuidv4 } from 'uuid';
import {
  LpProvider,
  LpSubmitParams,
  LpSubmitResult,
  LpFillCallback,
} from '../../common/lp-provider.interface';

/**
 * SimulatedLpProvider — MVP default LP
 *
 * Immediately fills the full order amount after a configurable delay (default 200ms).
 * This simulates a real LP responding with a complete fill, enabling end-to-end
 * testing of the OMS → LP Adapter → OMS round-trip without a live LP connection.
 *
 * Real LP integrations (Wintermute, B2C2, etc.) would replace this class with
 * a WebSocket or REST-callback implementation that implements the same interface.
 *
 * Partial fill simulation:
 *   If LP_SIMULATE_PARTIAL_FILLS=true, the provider sends two fills:
 *   fill #1 = 60% at FILL_DELAY_MS, fill #2 = 40% at FILL_DELAY_MS * 2.
 *   This exercises the partial-fill accumulation path in ExecutionService.
 */
@Injectable()
export class SimulatedLpProvider implements LpProvider {
  readonly name = 'SIMULATED';
  private readonly logger = new Logger(SimulatedLpProvider.name);
  private fillCallback: LpFillCallback | null = null;

  private readonly fillDelayMs: number;
  private readonly simulatePartials: boolean;

  constructor() {
    this.fillDelayMs = parseInt(process.env.LP_FILL_DELAY_MS ?? '200', 10);
    this.simulatePartials = process.env.LP_SIMULATE_PARTIAL_FILLS === 'true';
  }

  registerFillCallback(cb: LpFillCallback): void {
    this.fillCallback = cb;
  }

  async submitOrder(params: LpSubmitParams): Promise<LpSubmitResult> {
    const lpOrderId = `SIM-${uuidv4()}`;
    this.logger.log(
      `Simulated LP accepted orderId=${params.orderId} → lpOrderId=${lpOrderId}`,
    );

    if (this.simulatePartials) {
      this.schedulePartialFills(lpOrderId, params);
    } else {
      this.scheduleFullFill(lpOrderId, params);
    }

    return { lpOrderId };
  }

  // ── Private scheduling helpers ─────────────────────────────────────────────

  private scheduleFullFill(lpOrderId: string, params: LpSubmitParams): void {
    setTimeout(async () => {
      if (!this.fillCallback) {
        this.logger.warn(`No fill callback registered — dropping fill for ${lpOrderId}`);
        return;
      }
      try {
        await this.fillCallback({
          lpOrderId,
          fillBaseAmount: params.baseAmount,
          fillQuoteAmount: params.quoteAmount,
          isFinalFill: true,
          lpFillId: `SIM-FILL-${uuidv4()}`,
        });
      } catch (err) {
        this.logger.error(`Fill callback error for ${lpOrderId}: ${(err as Error).message}`);
      }
    }, this.fillDelayMs);
  }

  private schedulePartialFills(lpOrderId: string, params: LpSubmitParams): void {
    const base = BigInt(Math.round(parseFloat(params.baseAmount) * 1e8));
    const quote = BigInt(Math.round(parseFloat(params.quoteAmount) * 1e8));

    const fill1Base = (base * 60n) / 100n;
    const fill1Quote = (quote * 60n) / 100n;
    const fill2Base = base - fill1Base;
    const fill2Quote = quote - fill1Quote;

    const fmt = (v: bigint) => (Number(v) / 1e8).toFixed(8);

    // First partial fill at fillDelayMs
    setTimeout(async () => {
      if (!this.fillCallback) return;
      try {
        await this.fillCallback({
          lpOrderId,
          fillBaseAmount: fmt(fill1Base),
          fillQuoteAmount: fmt(fill1Quote),
          isFinalFill: false,
          lpFillId: `SIM-FILL1-${uuidv4()}`,
        });
      } catch (err) {
        this.logger.error(`Partial fill 1 callback error: ${(err as Error).message}`);
      }
    }, this.fillDelayMs);

    // Final fill at fillDelayMs * 2
    setTimeout(async () => {
      if (!this.fillCallback) return;
      try {
        await this.fillCallback({
          lpOrderId,
          fillBaseAmount: fmt(fill2Base),
          fillQuoteAmount: fmt(fill2Quote),
          isFinalFill: true,
          lpFillId: `SIM-FILL2-${uuidv4()}`,
        });
      } catch (err) {
        this.logger.error(`Partial fill 2 callback error: ${(err as Error).message}`);
      }
    }, this.fillDelayMs * 2);
  }
}

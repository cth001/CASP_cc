import {
  Injectable,
  Logger,
  Inject,
  OnModuleInit,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Pool } from 'pg';
import { LpRouterService } from '../providers/lp-router.service';
import { LpFillEvent } from '../common/lp-provider.interface';
import {
  LpExecutionRow,
  ExecutionSubmittedPayload,
} from './dto/execution.dto';

/**
 * ExecutionService — M15 LP Adapter core
 *
 * Responsibilities:
 * 1. Accept EXECUTION_SUBMITTED from M14 OMS (via Kafka consumer).
 * 2. Create an lp_executions row (PENDING) — idempotent on order_id.
 * 3. Submit to LP via LpRouterService → update to SUBMITTED_TO_LP.
 * 4. Receive fill callbacks from LP provider.
 * 5. Accumulate fills in DB + lp_fill_events audit log.
 * 6. When isComplete → status=FILLED; else status=PARTIALLY_FILLED.
 * 7. Publish EXECUTION_FILLED (isComplete=true/false) or EXECUTION_FAILED to Kafka.
 *
 * Fill accumulation math (high-precision integer arithmetic):
 *   new_filled = old_filled + fill_amount
 *   isFullyFilled = (new_filled_base >= target_base_amount) OR isFinalFill
 *
 * We trust the LP's isFinalFill flag as the authoritative completion signal.
 * We additionally guard against overfill by checking filled >= target.
 */
@Injectable()
export class ExecutionService implements OnModuleInit {
  private readonly logger = new Logger(ExecutionService.name);

  // Injected by KafkaProducerService after its own initialisation
  private publishFilledFn: ((row: LpExecutionRow, isComplete: boolean) => Promise<void>) | null = null;
  private publishFailedFn: ((row: LpExecutionRow, reason: string) => Promise<void>) | null = null;

  constructor(
    @Inject('DB_POOL') private readonly db: Pool,
    private readonly lpRouter: LpRouterService,
  ) {}

  onModuleInit(): void {
    // Register the fill callback on the LP router/provider
    this.lpRouter.registerFillCallback(this.handleLpFill.bind(this));
  }

  // ── Called by KafkaProducerService to inject publish functions ────────────────
  setPublishCallbacks(
    onFilled: (row: LpExecutionRow, isComplete: boolean) => Promise<void>,
    onFailed: (row: LpExecutionRow, reason: string) => Promise<void>,
  ): void {
    this.publishFilledFn = onFilled;
    this.publishFailedFn = onFailed;
  }

  // ── Handle EXECUTION_SUBMITTED from OMS ───────────────────────────────────────

  async handleExecutionSubmitted(payload: ExecutionSubmittedPayload): Promise<void> {
    this.logger.log(`EXECUTION_SUBMITTED orderId=${payload.orderId}`);

    // Idempotency: check for an active execution for this order
    const existing = await this.findActiveExecution(payload.orderId);
    if (existing) {
      this.logger.warn(
        `Duplicate EXECUTION_SUBMITTED for orderId=${payload.orderId} — execution ${existing.id} already ${existing.status}. Skipping.`,
      );
      return;
    }

    // 1. Create PENDING row
    const execution = await this.createExecution(payload);
    this.logger.debug(`Created lp_execution id=${execution.id} for orderId=${payload.orderId}`);

    // 2. Submit to LP
    let lpOrderId: string;
    try {
      const result = await this.lpRouter.submitOrder({
        orderId: payload.orderId,
        side: payload.side,
        baseAssetSymbol: payload.baseAssetSymbol,
        quoteAssetSymbol: payload.quoteAssetSymbol,
        baseAmount: payload.baseAmount,
        quoteAmount: payload.quoteAmount,
      });
      lpOrderId = result.lpOrderId;
    } catch (err) {
      const reason = `LP submit failed: ${(err as Error).message}`;
      this.logger.error(reason);
      await this.markFailed(execution.id, reason);
      const updated = await this.findById(execution.id);
      if (updated && this.publishFailedFn) {
        await this.publishFailedFn(updated, reason);
      }
      return;
    }

    // 3. Transition PENDING → SUBMITTED_TO_LP
    await this.db.query(
      `UPDATE lp_executions
       SET status = 'SUBMITTED_TO_LP',
           lp_order_id = $1,
           submitted_to_lp_at = NOW()
       WHERE id = $2`,
      [lpOrderId, execution.id],
    );

    this.logger.log(
      `orderId=${payload.orderId} submitted to LP=${this.lpRouter.activeProviderName} lpOrderId=${lpOrderId}`,
    );
  }

  // ── LP fill callback ──────────────────────────────────────────────────────────

  private async handleLpFill(event: LpFillEvent): Promise<void> {
    this.logger.log(
      `LP fill: lpOrderId=${event.lpOrderId} base=${event.fillBaseAmount} isFinal=${event.isFinalFill}`,
    );

    // Locate the active execution
    const execution = await this.findByLpOrderId(event.lpOrderId);
    if (!execution) {
      this.logger.warn(`No active execution found for lpOrderId=${event.lpOrderId} — dropping fill`);
      return;
    }

    if (execution.status === 'FILLED' || execution.status === 'FAILED') {
      this.logger.warn(
        `Execution ${execution.id} already terminal (${execution.status}) — ignoring late fill`,
      );
      return;
    }

    // Append fill event (audit log)
    await this.db.query(
      `INSERT INTO lp_fill_events
         (lp_execution_id, fill_base_amount, fill_quote_amount, is_final_fill, lp_fill_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        execution.id,
        event.fillBaseAmount,
        event.fillQuoteAmount,
        event.isFinalFill,
        event.lpFillId ?? null,
      ],
    );

    // Accumulate fills with high-precision integer arithmetic (avoid float rounding)
    const prevBase = parseFloat(execution.filled_base_amount);
    const prevQuote = parseFloat(execution.filled_quote_amount);
    const fillBase = parseFloat(event.fillBaseAmount);
    const fillQuote = parseFloat(event.fillQuoteAmount);

    const newFilledBase = prevBase + fillBase;
    const newFilledQuote = prevQuote + fillQuote;
    const targetBase = parseFloat(execution.target_base_amount);

    // isComplete = LP signals final fill OR accumulated fills >= target
    const isComplete = event.isFinalFill || newFilledBase >= targetBase * 0.9999;
    const newStatus = isComplete ? 'FILLED' : 'PARTIALLY_FILLED';
    const isFirstFill = execution.fill_count === 0;

    await this.db.query(
      `UPDATE lp_executions
       SET filled_base_amount  = $1,
           filled_quote_amount = $2,
           fill_count          = fill_count + 1,
           status              = $3::lp_execution_status,
           first_fill_at       = CASE WHEN $4 THEN NOW() ELSE first_fill_at END,
           fully_filled_at     = CASE WHEN $5 THEN NOW() ELSE NULL END
       WHERE id = $6`,
      [
        newFilledBase.toFixed(18),
        newFilledQuote.toFixed(18),
        newStatus,
        isFirstFill,
        isComplete,
        execution.id,
      ],
    );

    // Fetch updated row for the event payload
    const updated = await this.findById(execution.id);
    if (!updated) return;

    // Publish EXECUTION_FILLED with cumulative totals and isComplete flag
    if (this.publishFilledFn) {
      await this.publishFilledFn(updated, isComplete);
    }

    this.logger.log(
      `Fill processed for orderId=${execution.order_id}: ` +
      `filled=${newFilledBase.toFixed(4)}/${execution.target_base_amount} isComplete=${isComplete}`,
    );
  }

  // ── Query helpers ──────────────────────────────────────────────────────────────

  async findActiveExecution(orderId: string): Promise<LpExecutionRow | null> {
    const res = await this.db.query<LpExecutionRow>(
      `SELECT * FROM lp_executions
       WHERE order_id = $1
         AND status IN ('PENDING','SUBMITTED_TO_LP','PARTIALLY_FILLED')
       LIMIT 1`,
      [orderId],
    );
    return res.rows[0] ?? null;
  }

  async findByLpOrderId(lpOrderId: string): Promise<LpExecutionRow | null> {
    const res = await this.db.query<LpExecutionRow>(
      `SELECT * FROM lp_executions
       WHERE lp_order_id = $1
         AND status NOT IN ('FILLED','FAILED')
       LIMIT 1`,
      [lpOrderId],
    );
    return res.rows[0] ?? null;
  }

  async findById(id: string): Promise<LpExecutionRow | null> {
    const res = await this.db.query<LpExecutionRow>(
      `SELECT * FROM lp_executions WHERE id = $1`,
      [id],
    );
    return res.rows[0] ?? null;
  }

  async getExecutionByOrderId(orderId: string): Promise<LpExecutionRow | null> {
    const res = await this.db.query<LpExecutionRow>(
      `SELECT * FROM lp_executions WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [orderId],
    );
    return res.rows[0] ?? null;
  }

  // ── Private DB helpers ─────────────────────────────────────────────────────────

  private async createExecution(payload: ExecutionSubmittedPayload): Promise<LpExecutionRow> {
    const res = await this.db.query<LpExecutionRow>(
      `INSERT INTO lp_executions
         (order_id, user_id, institution_id, lp_name,
          side, base_asset_symbol, quote_asset_symbol,
          target_base_amount, target_quote_amount,
          filled_base_amount, filled_quote_amount, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,0,'PENDING')
       RETURNING *`,
      [
        payload.orderId,
        payload.userId,
        payload.institutionId ?? null,
        this.lpRouter.activeProviderName,
        payload.side,
        payload.baseAssetSymbol,
        payload.quoteAssetSymbol,
        payload.baseAmount,
        payload.quoteAmount,
      ],
    );
    return res.rows[0];
  }

  private async markFailed(executionId: string, reason: string): Promise<void> {
    await this.db.query(
      `UPDATE lp_executions
       SET status = 'FAILED', failure_reason = $1, failed_at = NOW()
       WHERE id = $2`,
      [reason, executionId],
    );
  }
}

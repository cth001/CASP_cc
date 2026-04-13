import {
  Injectable, Logger, Inject,
  NotFoundException, ConflictException, ForbiddenException, BadRequestException,
} from '@nestjs/common';
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { LedgerClientService } from '../common/ledger-client.service';
import { RfqClientService } from '../common/rfq-client.service';
import { KafkaProducerService } from '../kafka/kafka-producer.service';
import {
  OrderRow, OrderStatus, ListOrdersDto,
  TERMINAL_STATUSES, CANCELLABLE_STATUSES,
  AuthorizationConfirmedPayload, ExecutionFilledPayload, ExecutionFailedPayload,
} from './dto/order.dto';

@Injectable()
export class OrderService {
  private readonly logger = new Logger(OrderService.name);

  constructor(
    @Inject('DATABASE_POOL') private readonly db: Pool,
    private readonly ledger: LedgerClientService,
    private readonly rfq: RfqClientService,
    private readonly kafka: KafkaProducerService,
  ) {}

  // ── createFromAuthorization ───────────────────────────────────
  // Triggered by: Kafka AUTHORIZATION_CONFIRMED
  // Flow: fetch quote → INSERT order(AUTHORIZED) → freeze → FROZEN → submit to LP
  //
  async createFromAuthorization(payload: AuthorizationConfirmedPayload): Promise<void> {
    const { authorizationId, referenceId: quoteId, userId, institutionId } = payload;

    // ── Idempotency guard: one order per quote ──────────────────
    const existing = await this.db.query<OrderRow>(
      `SELECT id, status FROM orders WHERE quote_id = $1`,
      [quoteId],
    );
    if (existing.rowCount && existing.rowCount > 0) {
      this.logger.warn(
        `Order already exists for quote ${quoteId} (id=${existing.rows[0].id}) — skipping duplicate`,
      );
      return;
    }

    // ── Fetch quote details from M12 ─────────────────────────────
    const quote = await this.rfq.getQuote(quoteId);

    // ── INSERT order in AUTHORIZED state ─────────────────────────
    const freezeKey = `order:${uuidv4()}:freeze`;
    const order = (await this.db.query<OrderRow>(
      `INSERT INTO orders
         (quote_id, authorization_id, user_id, institution_id,
          base_asset_symbol, quote_asset_symbol, side,
          base_amount, quote_amount, fee_amount, net_amount,
          freeze_idempotency_key, authorized_at, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW(),'AUTHORIZED')
       RETURNING *`,
      [
        quoteId, authorizationId, userId, institutionId ?? null,
        quote.base_asset_symbol, quote.quote_asset_symbol, quote.side,
        quote.base_amount, quote.quote_amount,
        quote.fee_amount ?? '0', quote.net_amount ?? quote.quote_amount,
        freezeKey,
      ],
    )).rows[0];

    void this.appendEvent(order.id, null, 'AUTHORIZED', 'AUTHORIZATION_CONFIRMED', { quoteId, authorizationId });

    void this.kafka.publishOrderCreated(order);
    this.logger.log(`Order CREATED: ${order.id} quote=${quoteId} side=${order.side}`);

    // ── Request Ledger freeze (transition to FREEZING before HTTP call) ─
    await this.transition(order.id, 'AUTHORIZED', 'FREEZING', 'FREEZE_REQUESTED');

    try {
      // Freeze the sell-side asset:
      // BUY:  freeze quote_asset (user pays quote_amount)
      // SELL: freeze base_asset  (user delivers base_amount)
      const [freezeAsset, freezeAmount] =
        order.side === 'BUY'
          ? [order.quote_asset_symbol, order.quote_amount]
          : [order.base_asset_symbol, order.base_amount];

      await this.ledger.freeze({
        accountId: userId,
        assetId: freezeAsset,
        amount: freezeAmount,
        referenceId: order.id,
        correlationId: order.id,
        idempotencyKey: freezeKey,
      });
    } catch (err) {
      // Freeze failed — mark FAILED
      await this.markFailed(order.id, `Ledger freeze failed: ${(err as Error).message}`);
      void this.kafka.publishOrderFailed(order.id, `Ledger freeze failed: ${(err as Error).message}`);
      return;
    }

    // ── Freeze OK → FROZEN, publish to LP ────────────────────────
    const frozenOrder = await this.transition(order.id, 'FREEZING', 'FROZEN', 'BALANCE_FROZEN', {
      frozen_at: new Date().toISOString(),
    });

    void this.kafka.publishOrderStatusChanged(frozenOrder);

    // Submit to LP adapter via Kafka (M15 consumes EXECUTION_SUBMITTED)
    await this.transition(frozenOrder.id, 'FROZEN', 'SUBMITTING', 'LP_SUBMIT_REQUESTED');
    void this.kafka.publishExecutionSubmitted(frozenOrder);
    this.logger.log(`Order SUBMITTING to LP: ${frozenOrder.id}`);
  }

  // ── handleExecutionFilled ─────────────────────────────────────
  // Triggered by: Kafka EXECUTION_FILLED (from M15 LP Adapter)
  //
  async handleExecutionFilled(payload: ExecutionFilledPayload): Promise<void> {
    const { orderId, lpOrderId, lpName, filledBaseAmount, filledQuoteAmount, isComplete } = payload;

    const order = await this.findById(orderId);
    if (!order) { this.logger.warn(`EXECUTION_FILLED for unknown order ${orderId}`); return; }

    if (TERMINAL_STATUSES.includes(order.status)) {
      this.logger.warn(`EXECUTION_FILLED on terminal order ${orderId} (${order.status}) — ignoring`);
      return;
    }

    // Accumulate fills
    const newFilledBase  = addDecimals(order.filled_base_amount,  filledBaseAmount);
    const newFilledQuote = addDecimals(order.filled_quote_amount, filledQuoteAmount);

    if (!isComplete) {
      // Partial fill
      await this.db.query(
        `UPDATE orders SET
           status = 'PARTIALLY_FILLED',
           lp_order_id = $2, lp_name = $3,
           filled_base_amount = $4, filled_quote_amount = $5
         WHERE id = $1`,
        [orderId, lpOrderId, lpName, newFilledBase, newFilledQuote],
      );
      void this.appendEvent(orderId, order.status, 'PARTIALLY_FILLED', 'EXECUTION_FILLED', payload);
      this.logger.log(`Order PARTIALLY_FILLED: ${orderId} base=${newFilledBase}`);
      return;
    }

    // Full fill — transition to FILLED, then settle
    await this.db.query(
      `UPDATE orders SET
         status = 'FILLED',
         lp_order_id = $2, lp_name = $3,
         filled_base_amount = $4, filled_quote_amount = $5,
         filled_at = NOW()
       WHERE id = $1`,
      [orderId, lpOrderId, lpName, newFilledBase, newFilledQuote],
    );
    void this.appendEvent(orderId, order.status, 'FILLED', 'EXECUTION_FILLED', payload);

    const filledOrder = (await this.db.query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId])).rows[0];
    void this.kafka.publishOrderFilled(filledOrder);
    this.logger.log(`Order FILLED: ${orderId}`);

    // Trigger settlement
    await this.settleOrder(filledOrder);
  }

  // ── handleExecutionFailed ─────────────────────────────────────
  // Triggered by: Kafka EXECUTION_FAILED (from M15 LP Adapter)
  //
  async handleExecutionFailed(payload: ExecutionFailedPayload): Promise<void> {
    const { orderId, reason } = payload;

    const order = await this.findById(orderId);
    if (!order) { this.logger.warn(`EXECUTION_FAILED for unknown order ${orderId}`); return; }
    if (TERMINAL_STATUSES.includes(order.status)) { return; }

    await this.markFailed(orderId, reason);

    // Release frozen funds back to available
    try {
      const [releaseAsset, releaseAmount] =
        order.side === 'BUY'
          ? [order.quote_asset_symbol, order.quote_amount]
          : [order.base_asset_symbol, order.base_amount];

      await this.ledger.releaseFrozen({
        accountId: order.user_id,
        assetId: releaseAsset,
        amount: releaseAmount,
        referenceId: order.id,
        correlationId: order.id,
        idempotencyKey: `order:${order.id}:release`,
      });
    } catch (releaseErr) {
      this.logger.error(
        `Failed to release frozen funds for failed order ${orderId}: ${(releaseErr as Error).message}`,
      );
    }

    void this.kafka.publishOrderFailed(orderId, reason);
    this.logger.warn(`Order FAILED: ${orderId} reason=${reason}`);
  }

  // ── cancelOrder ───────────────────────────────────────────────
  async cancelOrder(orderId: string, userId: string): Promise<OrderRow> {
    const order = await this.findById(orderId);
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);
    if (order.user_id !== userId) throw new ForbiddenException('Not your order');
    if (!CANCELLABLE_STATUSES.includes(order.status)) {
      throw new ConflictException(`Order in ${order.status} state cannot be cancelled`);
    }

    await this.db.query(
      `UPDATE orders SET status='CANCELLED', cancelled_at=NOW() WHERE id=$1`,
      [orderId],
    );
    void this.appendEvent(orderId, order.status, 'CANCELLED', 'USER_CANCELLED', {});

    // Release frozen funds if they were already frozen
    if (order.status === 'FROZEN') {
      const [releaseAsset, releaseAmount] =
        order.side === 'BUY'
          ? [order.quote_asset_symbol, order.quote_amount]
          : [order.base_asset_symbol, order.base_amount];
      try {
        await this.ledger.releaseFrozen({
          accountId: userId,
          assetId: releaseAsset,
          amount: releaseAmount,
          referenceId: order.id,
          correlationId: order.id,
          idempotencyKey: `order:${order.id}:release:cancel`,
        });
      } catch (err) {
        this.logger.error(`Release-frozen failed on cancel for ${orderId}: ${(err as Error).message}`);
      }
    }

    const cancelled = (await this.db.query<OrderRow>(`SELECT * FROM orders WHERE id=$1`, [orderId])).rows[0];
    void this.kafka.publishOrderStatusChanged(cancelled);
    return cancelled;
  }

  // ── getOrder ──────────────────────────────────────────────────
  async getOrder(orderId: string, userId: string): Promise<OrderRow> {
    const order = await this.findById(orderId);
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);
    if (order.user_id !== userId) throw new ForbiddenException('Not your order');
    return order;
  }

  // ── listOrders ────────────────────────────────────────────────
  async listOrders(userId: string, filters: ListOrdersDto): Promise<OrderRow[]> {
    const conditions = ['user_id = $1'];
    const params: unknown[] = [userId];
    let idx = 2;
    if (filters.status) { conditions.push(`status = $${idx++}`); params.push(filters.status); }
    if (filters.quoteId) { conditions.push(`quote_id = $${idx++}`); params.push(filters.quoteId); }
    params.push(filters.limit ?? 20, filters.offset ?? 0);
    const result = await this.db.query<OrderRow>(
      `SELECT * FROM orders WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC LIMIT $${idx++} OFFSET $${idx}`,
      params,
    );
    return result.rows;
  }

  // ── getOrderEvents ────────────────────────────────────────────
  async getOrderEvents(orderId: string, userId: string): Promise<unknown[]> {
    const order = await this.findById(orderId);
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);
    if (order.user_id !== userId) throw new ForbiddenException('Not your order');
    const result = await this.db.query(
      `SELECT * FROM order_events WHERE order_id = $1 ORDER BY created_at ASC`,
      [orderId],
    );
    return result.rows;
  }

  // ── Private helpers ───────────────────────────────────────────

  private async settleOrder(order: OrderRow): Promise<void> {
    const settleKey = `order:${order.id}:settle`;
    await this.db.query(
      `UPDATE orders SET status='SETTLING', settle_idempotency_key=$1 WHERE id=$2`,
      [settleKey, order.id],
    );
    void this.appendEvent(order.id, 'FILLED', 'SETTLING', 'SETTLE_REQUESTED', {});

    try {
      // BUY order:  seller (LP) delivers base_asset, buyer (user) pays quote_asset
      // SELL order: seller (user) delivers base_asset, LP pays quote_asset
      // For MVP: user account is both seller/buyer side (simplified — prod: LP has ledger account)
      const { base_asset_symbol, quote_asset_symbol, side, base_amount, quote_amount, user_id, id } = order;

      await this.ledger.settle({
        sellAccountId: user_id,
        sellAssetId: side === 'SELL' ? base_asset_symbol : quote_asset_symbol,
        sellAmount:   side === 'SELL' ? base_amount       : quote_amount,
        buyAccountId: user_id,
        buyAssetId:   side === 'SELL' ? quote_asset_symbol : base_asset_symbol,
        buyAmount:    side === 'SELL' ? quote_amount        : base_amount,
        referenceId: id,
        correlationId: id,
        idempotencyKey: settleKey,
      });
    } catch (err) {
      await this.markFailed(order.id, `Ledger settle failed: ${(err as Error).message}`);
      void this.kafka.publishOrderFailed(order.id, `Ledger settle failed: ${(err as Error).message}`);
      return;
    }

    await this.db.query(
      `UPDATE orders SET status='SETTLED', settled_at=NOW() WHERE id=$1`,
      [order.id],
    );
    void this.appendEvent(order.id, 'SETTLING', 'SETTLED', 'BALANCE_SETTLED', {});

    const settledOrder = (await this.db.query<OrderRow>(`SELECT * FROM orders WHERE id=$1`, [order.id])).rows[0];
    void this.kafka.publishOrderSettled(settledOrder);
    this.logger.log(`Order SETTLED: ${order.id}`);
  }

  private async transition(
    orderId: string,
    fromStatus: OrderStatus | null,
    toStatus: OrderStatus,
    eventType: string,
    extra: Record<string, unknown> = {},
  ): Promise<OrderRow> {
    const setClauses = ['status = $2'];
    const params: unknown[] = [orderId, toStatus];
    let idx = 3;

    const tsField: Record<string, string> = {
      FROZEN: 'frozen_at', SUBMITTED: 'submitted_at',
      FILLED: 'filled_at', SETTLED: 'settled_at',
    };
    if (tsField[toStatus]) { setClauses.push(`${tsField[toStatus]} = NOW()`); }
    for (const [k, v] of Object.entries(extra)) {
      setClauses.push(`${k} = $${idx++}`);
      params.push(v);
    }

    const whereClause = fromStatus
      ? `id = $1 AND status = '${fromStatus}'`
      : `id = $1`;

    const result = await this.db.query<OrderRow>(
      `UPDATE orders SET ${setClauses.join(', ')} WHERE ${whereClause} RETURNING *`,
      params,
    );

    if (!result.rowCount) {
      this.logger.warn(`Transition ${fromStatus}→${toStatus} no-op for order ${orderId} (already transitioned?)`);
      // Return current state
      return (await this.db.query<OrderRow>(`SELECT * FROM orders WHERE id=$1`, [orderId])).rows[0];
    }

    void this.appendEvent(orderId, fromStatus, toStatus, eventType, extra);
    return result.rows[0];
  }

  private async markFailed(orderId: string, reason: string): Promise<void> {
    await this.db.query(
      `UPDATE orders SET status='FAILED', failure_reason=$1, failed_at=NOW() WHERE id=$2 AND status != 'FAILED'`,
      [reason, orderId],
    );
    void this.appendEvent(orderId, null, 'FAILED', 'ORDER_FAILED', { reason });
  }

  private async findById(orderId: string): Promise<OrderRow | null> {
    const result = await this.db.query<OrderRow>(`SELECT * FROM orders WHERE id=$1`, [orderId]);
    return result.rowCount ? result.rows[0] : null;
  }

  private async appendEvent(
    orderId: string,
    fromStatus: OrderStatus | string | null,
    toStatus: OrderStatus | string,
    eventType: string,
    payload: unknown,
  ): Promise<void> {
    try {
      await this.db.query(
        `INSERT INTO order_events (order_id, from_status, to_status, event_type, payload)
         VALUES ($1, $2, $3, $4, $5)`,
        [orderId, fromStatus, toStatus, eventType, JSON.stringify(payload)],
      );
    } catch (err) {
      this.logger.error(`Failed to append order event for ${orderId}: ${(err as Error).message}`);
    }
  }
}

// ── Arithmetic helper ─────────────────────────────────────────
function addDecimals(a: string, b: string): string {
  return (parseFloat(a) + parseFloat(b)).toFixed(18);
}

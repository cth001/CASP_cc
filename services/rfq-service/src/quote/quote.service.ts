import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ConflictException,
  Inject,
  Logger,
} from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { Redis } from 'ioredis';
import { Producer } from 'kafkajs';
import { KafkaTopics } from '@casp/shared';
import { IssueQuoteDto, ReplaceQuoteDto } from './dto/quote.dto';
import { RfqService } from '../rfq/rfq.service';

type QuoteStatus =
  | 'DRAFT_INTERNAL'
  | 'ISSUED'
  | 'VIEWED'
  | 'EXPIRED'
  | 'INVALIDATED'
  | 'CONSUMED'
  | 'REPLACED';

interface QuoteRow {
  id: string;
  rfq_id: string;
  trader_id: string | null;
  base_amount: string;
  quote_amount: string;
  fee_amount: string;
  net_amount: string;
  price: string;
  markup_bps: number | null;
  fee_bps: number | null;
  ttl_seconds: number;
  status: QuoteStatus;
  version: number;
  replaces_quote_id: string | null;
  replaced_by_id: string | null;
  invalidation_reason: string | null;
  issued_at: string | null;
  viewed_at: string | null;
  consumed_at: string | null;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

interface PricingSnapshotRow {
  id: string;
  quote_id: string;
  lp_id: string;
  lp_bid: string | null;
  lp_ask: string | null;
  lp_spread: string | null;
  lp_data_timestamp: string;
  mid_price: string;
  markup_bps: number | null;
  fee_bps: number | null;
  raw_pricing_data: Record<string, unknown>;
  created_at: string;
}

/** Redis key for quote TTL sorted set (score = expiresAt epoch ms) */
const QUOTE_EXPIRY_KEY = 'quotes:expiry';

/** Default TTL in seconds if not specified */
const DEFAULT_TTL_SECONDS = 60;

/**
 * Multiply string numeric by a basis-points value, returning a string with 18 dp.
 * e.g. mulBps('65000.00', 10) → '65.0000...' (0.10% of 65000)
 */
function mulBps(amount: string, bps: number): string {
  const a = parseFloat(amount);
  return ((a * bps) / 10000).toFixed(18);
}

/** String subtraction — throws if result < 0 */
function strSub(a: string, b: string): string {
  const result = parseFloat(a) - parseFloat(b);
  if (result < 0) throw new BadRequestException('Numeric underflow in quote calculation');
  return result.toFixed(18);
}

/** String division for price calculation */
function strDiv(numerator: string, denominator: string): string {
  const d = parseFloat(denominator);
  if (d === 0) throw new BadRequestException('Cannot divide by zero in price calculation');
  return (parseFloat(numerator) / d).toFixed(18);
}

@Injectable()
export class QuoteService {
  private readonly logger = new Logger(QuoteService.name);

  constructor(
    @Inject('DATABASE_POOL') private db: Pool,
    @Inject('REDIS_CLIENT') private redis: Redis,
    @Inject('KAFKA_PRODUCER') private kafka: Producer,
    private rfqService: RfqService,
  ) {}

  // ─── Issue Quote ──────────────────────────────────────────────

  /**
   * Full quote issuance flow:
   * 1. Validate RFQ is in ASSIGNED state
   * 2. Calculate price, feeAmount, netAmount
   * 3. INSERT quote as DRAFT_INTERNAL
   * 4. INSERT immutable quote_pricing_snapshots record
   * 5. Transition quote → ISSUED, set issued_at + expires_at
   * 6. Mark RFQ → QUOTED
   * 7. Store expiry in Redis sorted set
   * 8. Publish QUOTE_ISSUED Kafka event
   */
  async issueQuote(dto: IssueQuoteDto, traderId: string): Promise<QuoteRow> {
    const rfq = await this.rfqService.findById(dto.rfqId);

    if (rfq.status !== 'ASSIGNED') {
      throw new BadRequestException(
        `RFQ ${dto.rfqId} is in status ${rfq.status} — can only quote ASSIGNED RFQs`,
      );
    }

    const ttlSeconds = dto.ttlSeconds ?? DEFAULT_TTL_SECONDS;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);

    // Calculated fields
    const price = strDiv(dto.quoteAmount, dto.baseAmount);
    const feeAmount = dto.feeBps ? mulBps(dto.quoteAmount, dto.feeBps) : '0.000000000000000000';
    const netAmount = strSub(dto.quoteAmount, feeAmount);

    const client = await this.db.connect();
    let quoteId: string;
    try {
      await client.query('BEGIN');

      // 1. Insert quote in DRAFT_INTERNAL
      const insertResult = await client.query<QuoteRow>(
        `INSERT INTO quotes (
           rfq_id, trader_id, base_amount, quote_amount, fee_amount, net_amount,
           price, markup_bps, fee_bps, ttl_seconds, status, version
         ) VALUES ($1,$2,$3::numeric,$4::numeric,$5::numeric,$6::numeric,$7::numeric,$8,$9,$10,'DRAFT_INTERNAL',1)
         RETURNING *`,
        [
          dto.rfqId,
          traderId,
          dto.baseAmount,
          dto.quoteAmount,
          feeAmount,
          netAmount,
          price,
          dto.markupBps ?? null,
          dto.feeBps ?? null,
          ttlSeconds,
        ],
      );
      const draft = insertResult.rows[0];
      quoteId = draft.id;

      // 2. Write immutable pricing snapshot (no updated_at column)
      await client.query<PricingSnapshotRow>(
        `INSERT INTO quote_pricing_snapshots (
           quote_id, lp_id, lp_bid, lp_ask, lp_spread,
           lp_data_timestamp, mid_price, markup_bps, fee_bps, raw_pricing_data
         ) VALUES ($1,$2,$3::numeric,$4::numeric,$5::numeric,$6::timestamptz,$7::numeric,$8,$9,$10)`,
        [
          quoteId,
          dto.pricingSnapshot.lpId,
          dto.pricingSnapshot.lpBid ?? null,
          dto.pricingSnapshot.lpAsk ?? null,
          dto.pricingSnapshot.lpSpread ?? null,
          dto.pricingSnapshot.lpDataTimestamp,
          dto.pricingSnapshot.midPrice,
          dto.markupBps ?? null,
          dto.feeBps ?? null,
          JSON.stringify(dto.pricingSnapshot.rawPricingData),
        ],
      );

      // 3. Transition to ISSUED
      const issuedResult = await client.query<QuoteRow>(
        `UPDATE quotes
         SET status = 'ISSUED', issued_at = $1, expires_at = $2, updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [now.toISOString(), expiresAt.toISOString(), quoteId],
      );
      const issued = issuedResult.rows[0];

      // 4. Mark RFQ as QUOTED
      await client.query(
        `UPDATE rfq_requests SET status = 'QUOTED', updated_at = NOW() WHERE id = $1`,
        [dto.rfqId],
      );

      await client.query('COMMIT');

      // 5. Store expiry score in Redis sorted set (outside TX — safe to retry)
      await this.redis.zadd(QUOTE_EXPIRY_KEY, expiresAt.getTime(), quoteId);

      // 6. Publish Kafka event
      await this.publishEvent(KafkaTopics.QUOTE_ISSUED, {
        quoteId,
        rfqId: dto.rfqId,
        traderId,
        baseAmount: dto.baseAmount,
        quoteAmount: dto.quoteAmount,
        feeAmount,
        netAmount,
        price,
        expiresAt: expiresAt.toISOString(),
        ttlSeconds,
        timestamp: now.toISOString(),
      });

      this.logger.log(
        `Quote issued: ${quoteId} for RFQ=${dto.rfqId} trader=${traderId} expires=${expiresAt.toISOString()}`,
      );

      return issued;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // ─── View Quote ───────────────────────────────────────────────

  /**
   * Called when the customer/client first views a quote.
   * ISSUED → VIEWED. Idempotent (already VIEWED returns as-is).
   */
  async viewQuote(quoteId: string, userId: string): Promise<QuoteRow> {
    const quote = await this.findById(quoteId);

    // Verify the viewing user owns the originating RFQ
    const rfq = await this.rfqService.findById(quote.rfq_id);
    if (rfq.user_id !== userId) {
      throw new BadRequestException('You are not the owner of this RFQ');
    }

    if (quote.status === 'VIEWED') {
      return quote; // idempotent
    }

    if (quote.status !== 'ISSUED') {
      throw new BadRequestException(
        `Cannot view quote in status ${quote.status}`,
      );
    }

    const result = await this.db.query<QuoteRow>(
      `UPDATE quotes
       SET status = 'VIEWED', viewed_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND status = 'ISSUED'
       RETURNING *`,
      [quoteId],
    );

    if (result.rowCount === 0) {
      // Concurrent update race — re-fetch and return
      return this.findById(quoteId);
    }

    this.logger.log(`Quote viewed: ${quoteId}`);
    return result.rows[0];
  }

  // ─── Consume Quote ────────────────────────────────────────────

  /**
   * Called by Trade Authorization Service (M13) via X-Service-Key
   * when a trade has been authorized. ISSUED or VIEWED → CONSUMED.
   */
  async consumeQuote(quoteId: string): Promise<QuoteRow> {
    const quote = await this.findById(quoteId);

    if (quote.status !== 'ISSUED' && quote.status !== 'VIEWED') {
      throw new BadRequestException(
        `Cannot consume quote in status ${quote.status}`,
      );
    }

    const result = await this.db.query<QuoteRow>(
      `UPDATE quotes
       SET status = 'CONSUMED', consumed_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND status IN ('ISSUED','VIEWED')
       RETURNING *`,
      [quoteId],
    );

    if (result.rowCount === 0) {
      throw new ConflictException(
        `Quote ${quoteId} could not be consumed — concurrent state change`,
      );
    }

    // Remove from expiry set — consumed quotes don't expire
    await this.redis.zrem(QUOTE_EXPIRY_KEY, quoteId);

    this.logger.log(`Quote consumed: ${quoteId}`);
    return result.rows[0];
  }

  // ─── Replace Quote ────────────────────────────────────────────

  /**
   * Trader re-prices a quote. The old quote is marked REPLACED with a
   * back-reference to the new quote. The new quote gets version = old.version + 1.
   * Both changes happen atomically so there is no window where neither quote is live.
   */
  async replaceQuote(dto: ReplaceQuoteDto, traderId: string): Promise<QuoteRow> {
    const oldQuote = await this.findById(dto.replacesQuoteId);

    if (oldQuote.status !== 'ISSUED' && oldQuote.status !== 'VIEWED') {
      throw new BadRequestException(
        `Cannot replace quote in status ${oldQuote.status}`,
      );
    }

    // Ensure replacement targets the same RFQ
    if (oldQuote.rfq_id !== dto.rfqId) {
      throw new BadRequestException(
        'Replacement quote must target the same RFQ as the original',
      );
    }

    const ttlSeconds = dto.ttlSeconds ?? DEFAULT_TTL_SECONDS;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);

    const price = strDiv(dto.quoteAmount, dto.baseAmount);
    const feeAmount = dto.feeBps ? mulBps(dto.quoteAmount, dto.feeBps) : '0.000000000000000000';
    const netAmount = strSub(dto.quoteAmount, feeAmount);

    const client: PoolClient = await this.db.connect();
    let newQuote: QuoteRow;
    try {
      await client.query('BEGIN');

      // Insert new quote at next version number
      const insertResult = await client.query<QuoteRow>(
        `INSERT INTO quotes (
           rfq_id, trader_id, base_amount, quote_amount, fee_amount, net_amount,
           price, markup_bps, fee_bps, ttl_seconds, status, version,
           replaces_quote_id, issued_at, expires_at
         ) VALUES ($1,$2,$3::numeric,$4::numeric,$5::numeric,$6::numeric,$7::numeric,$8,$9,$10,
                   'ISSUED',$11,$12,$13,$14)
         RETURNING *`,
        [
          dto.rfqId,
          traderId,
          dto.baseAmount,
          dto.quoteAmount,
          feeAmount,
          netAmount,
          price,
          dto.markupBps ?? null,
          dto.feeBps ?? null,
          ttlSeconds,
          oldQuote.version + 1,
          dto.replacesQuoteId,
          now.toISOString(),
          expiresAt.toISOString(),
        ],
      );
      newQuote = insertResult.rows[0];

      // Write immutable pricing snapshot for the new quote
      await client.query(
        `INSERT INTO quote_pricing_snapshots (
           quote_id, lp_id, lp_bid, lp_ask, lp_spread,
           lp_data_timestamp, mid_price, markup_bps, fee_bps, raw_pricing_data
         ) VALUES ($1,$2,$3::numeric,$4::numeric,$5::numeric,$6::timestamptz,$7::numeric,$8,$9,$10)`,
        [
          newQuote.id,
          dto.pricingSnapshot.lpId,
          dto.pricingSnapshot.lpBid ?? null,
          dto.pricingSnapshot.lpAsk ?? null,
          dto.pricingSnapshot.lpSpread ?? null,
          dto.pricingSnapshot.lpDataTimestamp,
          dto.pricingSnapshot.midPrice,
          dto.markupBps ?? null,
          dto.feeBps ?? null,
          JSON.stringify(dto.pricingSnapshot.rawPricingData),
        ],
      );

      // Mark old quote as REPLACED with forward-pointer
      await client.query(
        `UPDATE quotes
         SET status = 'REPLACED', replaced_by_id = $1, updated_at = NOW()
         WHERE id = $2`,
        [newQuote.id, dto.replacesQuoteId],
      );

      await client.query('COMMIT');

      // Update Redis: remove old, add new
      await this.redis
        .pipeline()
        .zrem(QUOTE_EXPIRY_KEY, dto.replacesQuoteId)
        .zadd(QUOTE_EXPIRY_KEY, expiresAt.getTime(), newQuote.id)
        .exec();

      await this.publishEvent(KafkaTopics.QUOTE_ISSUED, {
        quoteId: newQuote.id,
        rfqId: dto.rfqId,
        traderId,
        baseAmount: dto.baseAmount,
        quoteAmount: dto.quoteAmount,
        feeAmount,
        netAmount,
        price,
        replacesQuoteId: dto.replacesQuoteId,
        version: newQuote.version,
        expiresAt: expiresAt.toISOString(),
        ttlSeconds,
        timestamp: now.toISOString(),
      });

      this.logger.log(
        `Quote replaced: old=${dto.replacesQuoteId} new=${newQuote.id} v${newQuote.version}`,
      );
      return newQuote;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // ─── Invalidate Quote ─────────────────────────────────────────

  /**
   * Manually invalidate a live quote (trader-initiated or risk-triggered).
   * ISSUED or VIEWED → INVALIDATED.
   */
  async invalidateQuote(quoteId: string, reason: string): Promise<QuoteRow> {
    const quote = await this.findById(quoteId);

    if (quote.status !== 'ISSUED' && quote.status !== 'VIEWED') {
      throw new BadRequestException(
        `Cannot invalidate quote in status ${quote.status}`,
      );
    }

    const result = await this.db.query<QuoteRow>(
      `UPDATE quotes
       SET status = 'INVALIDATED', invalidation_reason = $1, updated_at = NOW()
       WHERE id = $2 AND status IN ('ISSUED','VIEWED')
       RETURNING *`,
      [reason, quoteId],
    );

    if (result.rowCount === 0) {
      throw new ConflictException(
        `Quote ${quoteId} could not be invalidated — concurrent state change`,
      );
    }

    await this.redis.zrem(QUOTE_EXPIRY_KEY, quoteId);

    await this.publishEvent(KafkaTopics.QUOTE_EXPIRED, {
      quoteId,
      reason: 'INVALIDATED',
      invalidationReason: reason,
      timestamp: new Date().toISOString(),
    });

    this.logger.log(`Quote invalidated: ${quoteId} reason="${reason}"`);
    return result.rows[0];
  }

  // ─── Expire Quotes (called by scheduler every 5s) ─────────────

  /**
   * Reads quotes from Redis sorted set whose score (expiresAt ms) ≤ now.
   * Batch-updates DB status → EXPIRED and publishes QUOTE_EXPIRED events.
   * Removes processed keys from the sorted set.
   */
  async expireQuotes(): Promise<void> {
    const now = Date.now();

    // Get all expired quote IDs (score ≤ now)
    const expiredIds = await this.redis.zrangebyscore(
      QUOTE_EXPIRY_KEY,
      '-inf',
      now,
    );

    if (expiredIds.length === 0) return;

    // Batch DB update: only transition ISSUED/VIEWED → EXPIRED
    const updateResult = await this.db.query<{ id: string }>(
      `UPDATE quotes
       SET status = 'EXPIRED', updated_at = NOW()
       WHERE id = ANY($1::uuid[])
         AND status IN ('ISSUED','VIEWED')
       RETURNING id`,
      [expiredIds],
    );

    const actuallyExpired = updateResult.rows.map((r) => r.id);

    if (actuallyExpired.length > 0) {
      // Remove all processed from sorted set (including already-transitioned ones)
      await this.redis.zrem(QUOTE_EXPIRY_KEY, ...expiredIds);

      // Publish one Kafka event per expired quote
      await Promise.allSettled(
        actuallyExpired.map((quoteId) =>
          this.publishEvent(KafkaTopics.QUOTE_EXPIRED, {
            quoteId,
            reason: 'TTL_ELAPSED',
            timestamp: new Date().toISOString(),
          }),
        ),
      );

      this.logger.log(
        `Expired ${actuallyExpired.length} quotes (scanned ${expiredIds.length})`,
      );
    } else {
      // IDs were in Redis but already in terminal state — clean up
      await this.redis.zrem(QUOTE_EXPIRY_KEY, ...expiredIds);
    }
  }

  // ─── Queries ──────────────────────────────────────────────────

  async findById(quoteId: string): Promise<QuoteRow> {
    const result = await this.db.query<QuoteRow>(
      `SELECT q.*, ps.lp_id, ps.mid_price, ps.raw_pricing_data
       FROM quotes q
       LEFT JOIN quote_pricing_snapshots ps ON ps.quote_id = q.id
       WHERE q.id = $1`,
      [quoteId],
    );
    if (result.rowCount === 0) {
      throw new NotFoundException(`Quote ${quoteId} not found`);
    }
    return result.rows[0];
  }

  async findByRfqId(rfqId: string): Promise<QuoteRow[]> {
    const result = await this.db.query<QuoteRow>(
      `SELECT q.*, ps.lp_id, ps.mid_price
       FROM quotes q
       LEFT JOIN quote_pricing_snapshots ps ON ps.quote_id = q.id
       WHERE q.rfq_id = $1
       ORDER BY q.version DESC`,
      [rfqId],
    );
    return result.rows;
  }

  async getPricingSnapshot(quoteId: string): Promise<PricingSnapshotRow> {
    const result = await this.db.query<PricingSnapshotRow>(
      `SELECT * FROM quote_pricing_snapshots WHERE quote_id = $1`,
      [quoteId],
    );
    if (result.rowCount === 0) {
      throw new NotFoundException(`Pricing snapshot for quote ${quoteId} not found`);
    }
    return result.rows[0];
  }

  // ─── Helpers ──────────────────────────────────────────────────

  private async publishEvent(topic: string, data: object): Promise<void> {
    try {
      await this.kafka.send({ topic, messages: [{ value: JSON.stringify(data) }] });
    } catch (err) {
      this.logger.error(`Kafka publish failed on ${topic}:`, err);
    }
  }
}

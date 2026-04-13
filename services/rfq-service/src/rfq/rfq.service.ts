import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  Inject,
  Logger,
} from '@nestjs/common';
import { Pool } from 'pg';
import { Producer } from 'kafkajs';
import { KafkaTopics } from '@casp/shared';
import { CreateRfqDto, AssignTraderDto } from './dto/rfq.dto';

type RfqStatus = 'PENDING' | 'ASSIGNED' | 'QUOTED' | 'EXPIRED' | 'CANCELLED' | 'REJECTED_BY_RISK';

interface RfqRow {
  id: string;
  user_id: string;
  account_id: string | null;
  base_asset_id: string;
  quote_asset_id: string;
  side: 'BUY' | 'SELL';
  base_amount: string | null;
  quote_amount: string | null;
  assigned_trader_id: string | null;
  agent_type: string | null;
  risk_decision_id: string | null;
  risk_result: string | null;
  status: RfqStatus;
  expires_at: string | null;
  client_notes: string | null;
  source_channel: string | null;
  created_at: string;
  updated_at: string;
}

/** RFQ lifetime from creation to auto-expiry (5 minutes) */
const RFQ_TTL_SECONDS = 5 * 60;

@Injectable()
export class RfqService {
  private readonly logger = new Logger(RfqService.name);

  constructor(
    @Inject('DATABASE_POOL') private db: Pool,
    @Inject('KAFKA_PRODUCER') private kafka: Producer,
  ) {}

  // ─── Create RFQ ───────────────────────────────────────────────

  async create(dto: CreateRfqDto, userId: string): Promise<RfqRow> {
    // Exactly one of base_amount or quote_amount must be provided
    if (!dto.baseAmount && !dto.quoteAmount) {
      throw new BadRequestException(
        'Either baseAmount or quoteAmount must be specified',
      );
    }
    if (dto.baseAmount && dto.quoteAmount) {
      throw new BadRequestException(
        'Specify either baseAmount or quoteAmount, not both',
      );
    }

    // Validate assets exist and are active
    const assetCheck = await this.db.query(
      `SELECT id FROM assets WHERE id = ANY($1) AND is_active = TRUE`,
      [[dto.baseAssetId, dto.quoteAssetId]],
    );
    if (assetCheck.rowCount !== 2) {
      throw new BadRequestException(
        'One or more assets are invalid or inactive',
      );
    }

    if (dto.baseAssetId === dto.quoteAssetId) {
      throw new BadRequestException('base and quote asset cannot be the same');
    }

    const expiresAt = new Date(Date.now() + RFQ_TTL_SECONDS * 1000);

    const result = await this.db.query<RfqRow>(
      `INSERT INTO rfq_requests (
         user_id, account_id, base_asset_id, quote_asset_id,
         side, base_amount, quote_amount, client_notes,
         source_channel, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6::numeric,$7::numeric,$8,$9,$10)
       RETURNING *`,
      [
        userId,
        dto.accountId ?? null,
        dto.baseAssetId,
        dto.quoteAssetId,
        dto.side,
        dto.baseAmount ?? null,
        dto.quoteAmount ?? null,
        dto.clientNotes ?? null,
        dto.sourceChannel ?? 'WEB',
        expiresAt,
      ],
    );

    const rfq = result.rows[0];

    await this.publishEvent(KafkaTopics.RFQ_CREATED, {
      rfqId: rfq.id,
      userId,
      side: rfq.side,
      baseAssetId: rfq.base_asset_id,
      quoteAssetId: rfq.quote_asset_id,
      baseAmount: rfq.base_amount,
      quoteAmount: rfq.quote_amount,
      sourceChannel: rfq.source_channel,
      timestamp: new Date().toISOString(),
    });

    this.logger.log(
      `RFQ created: ${rfq.id} user=${userId} ${rfq.side} base=${rfq.base_asset_id}`,
    );
    return rfq;
  }

  // ─── Assign Trader ────────────────────────────────────────────

  /**
   * Assign a trader or AI agent to an RFQ.
   * Called either by the auto-assign scheduler or by the Trader Console (HUMAN).
   * Only PENDING RFQs can be assigned.
   */
  async assign(rfqId: string, dto: AssignTraderDto): Promise<RfqRow> {
    const rfq = await this.findById(rfqId);

    if (rfq.status !== 'PENDING') {
      throw new BadRequestException(
        `RFQ ${rfqId} is in status ${rfq.status} — only PENDING RFQs can be assigned`,
      );
    }

    if (rfq.expires_at && new Date(rfq.expires_at) < new Date()) {
      // Auto-expire it
      await this.expire(rfqId);
      throw new BadRequestException(`RFQ ${rfqId} has already expired`);
    }

    const result = await this.db.query<RfqRow>(
      `UPDATE rfq_requests
       SET status = 'ASSIGNED',
           assigned_trader_id = $1,
           agent_type = $2,
           updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [
        dto.traderId ?? null,
        dto.agentType ?? (dto.traderId ? 'HUMAN' : 'AI'),
        rfqId,
      ],
    );

    const updated = result.rows[0];

    await this.publishEvent(KafkaTopics.RFQ_ASSIGNED, {
      rfqId,
      assignedTraderId: dto.traderId ?? null,
      agentType: updated.agent_type,
      timestamp: new Date().toISOString(),
    });

    this.logger.log(
      `RFQ assigned: ${rfqId} → trader=${dto.traderId ?? 'AI'} agentType=${updated.agent_type}`,
    );
    return updated;
  }

  // ─── Cancel RFQ ───────────────────────────────────────────────

  async cancel(rfqId: string, userId: string): Promise<RfqRow> {
    const rfq = await this.findById(rfqId);

    if (rfq.user_id !== userId) {
      throw new ForbiddenException('You can only cancel your own RFQ');
    }

    const terminalStatuses: RfqStatus[] = ['EXPIRED', 'CANCELLED', 'REJECTED_BY_RISK'];
    if (terminalStatuses.includes(rfq.status)) {
      throw new BadRequestException(
        `RFQ ${rfqId} is already in terminal status: ${rfq.status}`,
      );
    }

    const result = await this.db.query<RfqRow>(
      `UPDATE rfq_requests SET status = 'CANCELLED', updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [rfqId],
    );

    return result.rows[0];
  }

  // ─── Expire RFQ (called by scheduler) ────────────────────────

  async expire(rfqId: string): Promise<void> {
    await this.db.query(
      `UPDATE rfq_requests
       SET status = 'EXPIRED', updated_at = NOW()
       WHERE id = $1 AND status NOT IN ('EXPIRED','CANCELLED','QUOTED','REJECTED_BY_RISK')`,
      [rfqId],
    );
  }

  // ─── Queries ──────────────────────────────────────────────────

  async findById(rfqId: string): Promise<RfqRow> {
    const result = await this.db.query<RfqRow>(
      `SELECT r.*,
              ba.symbol as base_symbol, qa.symbol as quote_symbol
       FROM rfq_requests r
       JOIN assets ba ON ba.id = r.base_asset_id
       JOIN assets qa ON qa.id = r.quote_asset_id
       WHERE r.id = $1`,
      [rfqId],
    );
    if (result.rowCount === 0) throw new NotFoundException(`RFQ ${rfqId} not found`);
    return result.rows[0];
  }

  async listForUser(userId: string, status?: string, limit = 20, before?: Date): Promise<RfqRow[]> {
    const params: unknown[] = [userId, limit];
    let dateClause = '';
    if (before) {
      params.push(before.toISOString());
      dateClause = `AND r.created_at < $${params.length}`;
    }
    let statusClause = '';
    if (status) {
      params.push(status);
      statusClause = `AND r.status = $${params.length}`;
    }
    const result = await this.db.query<RfqRow>(
      `SELECT r.*,
              ba.symbol as base_symbol, qa.symbol as quote_symbol
       FROM rfq_requests r
       JOIN assets ba ON ba.id = r.base_asset_id
       JOIN assets qa ON qa.id = r.quote_asset_id
       WHERE r.user_id = $1
       ${statusClause} ${dateClause}
       ORDER BY r.created_at DESC
       LIMIT $2`,
      params,
    );
    return result.rows;
  }

  /** Trader view: all PENDING/ASSIGNED RFQs in the queue */
  async listQueue(traderId?: string, limit = 50): Promise<RfqRow[]> {
    const params: unknown[] = [limit];
    let traderClause = '';
    if (traderId) {
      params.push(traderId);
      traderClause = `AND (r.assigned_trader_id = $${params.length} OR r.assigned_trader_id IS NULL)`;
    }
    const result = await this.db.query<RfqRow>(
      `SELECT r.*,
              ba.symbol as base_symbol, qa.symbol as quote_symbol,
              u.email as user_email
       FROM rfq_requests r
       JOIN assets ba ON ba.id = r.base_asset_id
       JOIN assets qa ON qa.id = r.quote_asset_id
       JOIN users u ON u.id = r.user_id
       WHERE r.status IN ('PENDING','ASSIGNED')
         AND (r.expires_at IS NULL OR r.expires_at > NOW())
         ${traderClause}
       ORDER BY r.created_at ASC
       LIMIT $1`,
      params,
    );
    return result.rows;
  }

  // ─── Risk Rejection (called by Risk Engine via Kafka) ─────────

  async rejectByRisk(rfqId: string, riskDecisionId: string, riskResult: string): Promise<void> {
    await this.db.query(
      `UPDATE rfq_requests
       SET status = 'REJECTED_BY_RISK',
           risk_decision_id = $1,
           risk_result = $2,
           updated_at = NOW()
       WHERE id = $3`,
      [riskDecisionId, riskResult, rfqId],
    );
    this.logger.warn(`RFQ ${rfqId} rejected by risk: ${riskResult}`);
  }

  // ─── Mark as Quoted ───────────────────────────────────────────

  async markAsQuoted(rfqId: string): Promise<void> {
    await this.db.query(
      `UPDATE rfq_requests SET status = 'QUOTED', updated_at = NOW() WHERE id = $1`,
      [rfqId],
    );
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

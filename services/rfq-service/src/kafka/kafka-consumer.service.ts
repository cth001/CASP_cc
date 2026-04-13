import { Injectable, OnModuleInit, OnModuleDestroy, Logger, Inject } from '@nestjs/common';
import { Consumer, Kafka, EachMessagePayload } from 'kafkajs';
import { KafkaTopics } from '@casp/shared';
import { QuoteService } from '../quote/quote.service';
import { RfqService } from '../rfq/rfq.service';

/**
 * KafkaConsumerService for RFQ Service
 *
 * Subscribes to:
 *  - AUTHORIZATION_CONFIRMED  → consumeQuote() (M13 approved the trade)
 *  - AUTHORIZATION_DENIED     → invalidateQuote() (M13 rejected the trade)
 *  - AUTHORIZATION_EXPIRED    → invalidateQuote() (authorization window lapsed)
 *  - RFQ_RISK_REJECTED        → rfqService.rejectByRisk() (M11 risk engine veto)
 *
 * Manual commit pattern: offset committed only after successful processing
 * so that a crash mid-handler causes redelivery rather than silent data loss.
 */
@Injectable()
export class KafkaConsumerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KafkaConsumerService.name);
  private consumer!: Consumer;

  constructor(
    @Inject('KAFKA_CLIENT') private kafka: Kafka,
    private quoteService: QuoteService,
    private rfqService: RfqService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.consumer = this.kafka.consumer({
      groupId: process.env.KAFKA_CONSUMER_GROUP_ID ?? 'rfq-service-group',
    });

    await this.consumer.connect();

    await this.consumer.subscribe({
      topics: [
        KafkaTopics.AUTHORIZATION_CONFIRMED,
        KafkaTopics.AUTHORIZATION_DENIED,
        KafkaTopics.AUTHORIZATION_EXPIRED,
        KafkaTopics.RFQ_RISK_REJECTED,
      ],
      fromBeginning: false,
    });

    await this.consumer.run({
      autoCommit: false,
      eachMessage: async (payload: EachMessagePayload) => {
        await this.dispatch(payload);
      },
    });

    this.logger.log('Kafka consumer connected and subscribed');
  }

  async onModuleDestroy(): Promise<void> {
    await this.consumer?.disconnect();
  }

  // ─── Dispatch ─────────────────────────────────────────────────

  private async dispatch(payload: EachMessagePayload): Promise<void> {
    const { topic, partition, message } = payload;
    if (!message.value) return;

    let data: Record<string, unknown>;
    try {
      data = JSON.parse(message.value.toString()) as Record<string, unknown>;
    } catch {
      this.logger.error(`Non-JSON message on ${topic} — skipping`);
      await this.commitOffset(payload);
      return;
    }

    try {
      switch (topic) {
        case KafkaTopics.AUTHORIZATION_CONFIRMED:
          await this.handleAuthorizationConfirmed(data);
          break;

        case KafkaTopics.AUTHORIZATION_DENIED:
          await this.handleAuthorizationDenied(data);
          break;

        case KafkaTopics.AUTHORIZATION_EXPIRED:
          await this.handleAuthorizationExpired(data);
          break;

        case KafkaTopics.RFQ_RISK_REJECTED:
          await this.handleRiskRejected(data);
          break;

        default:
          this.logger.warn(`No handler for topic: ${topic}`);
      }

      await this.commitOffset(payload);
    } catch (err) {
      this.logger.error(
        `Failed to process message on ${topic} partition=${partition}: ${(err as Error).message}`,
        (err as Error).stack,
      );
      // Do NOT commit — message will be redelivered after consumer restart.
      // For a production system, implement a dead-letter queue after N retries.
    }
  }

  // ─── Handlers ─────────────────────────────────────────────────

  /**
   * M13 Trade Authorization Service approved the trade.
   * Mark the associated quote as CONSUMED.
   *
   * Expected payload: { quoteId: string, authorizationId: string }
   */
  private async handleAuthorizationConfirmed(data: Record<string, unknown>): Promise<void> {
    const quoteId = data['quoteId'] as string | undefined;
    if (!quoteId) {
      this.logger.warn('AUTHORIZATION_CONFIRMED missing quoteId');
      return;
    }

    try {
      await this.quoteService.consumeQuote(quoteId);
      this.logger.log(`Quote consumed via AUTHORIZATION_CONFIRMED: quoteId=${quoteId}`);
    } catch (err) {
      // If already CONSUMED or in terminal state, log and continue (idempotent)
      this.logger.warn(
        `consumeQuote(${quoteId}) failed (may be duplicate): ${(err as Error).message}`,
      );
    }
  }

  /**
   * M13 Trade Authorization Service denied the trade (risk or compliance).
   * Invalidate the quote so it cannot be re-consumed.
   *
   * Expected payload: { quoteId: string, reason: string }
   */
  private async handleAuthorizationDenied(data: Record<string, unknown>): Promise<void> {
    const quoteId = data['quoteId'] as string | undefined;
    const reason = (data['reason'] as string | undefined) ?? 'AUTHORIZATION_DENIED';
    if (!quoteId) {
      this.logger.warn('AUTHORIZATION_DENIED missing quoteId');
      return;
    }

    try {
      await this.quoteService.invalidateQuote(quoteId, reason);
      this.logger.log(`Quote invalidated via AUTHORIZATION_DENIED: quoteId=${quoteId}`);
    } catch (err) {
      this.logger.warn(
        `invalidateQuote(${quoteId}) failed (may already be terminal): ${(err as Error).message}`,
      );
    }
  }

  /**
   * Authorization window expired before the customer confirmed.
   * Invalidate the quote.
   *
   * Expected payload: { quoteId: string }
   */
  private async handleAuthorizationExpired(data: Record<string, unknown>): Promise<void> {
    const quoteId = data['quoteId'] as string | undefined;
    if (!quoteId) {
      this.logger.warn('AUTHORIZATION_EXPIRED missing quoteId');
      return;
    }

    try {
      await this.quoteService.invalidateQuote(quoteId, 'AUTHORIZATION_EXPIRED');
      this.logger.log(`Quote invalidated via AUTHORIZATION_EXPIRED: quoteId=${quoteId}`);
    } catch (err) {
      this.logger.warn(
        `invalidateQuote(${quoteId}) failed: ${(err as Error).message}`,
      );
    }
  }

  /**
   * M11 Risk Engine rejected an RFQ after analysis.
   * Mark the RFQ as REJECTED_BY_RISK.
   *
   * Expected payload: { rfqId: string, riskDecisionId: string, riskResult: string }
   */
  private async handleRiskRejected(data: Record<string, unknown>): Promise<void> {
    const rfqId = data['rfqId'] as string | undefined;
    const riskDecisionId = data['riskDecisionId'] as string | undefined;
    const riskResult = (data['riskResult'] as string | undefined) ?? 'RISK_REJECTED';

    if (!rfqId || !riskDecisionId) {
      this.logger.warn('RFQ_RISK_REJECTED missing rfqId or riskDecisionId');
      return;
    }

    await this.rfqService.rejectByRisk(rfqId, riskDecisionId, riskResult);
    this.logger.log(`RFQ ${rfqId} marked REJECTED_BY_RISK via Kafka`);
  }

  // ─── Helpers ──────────────────────────────────────────────────

  private async commitOffset({ topic, partition, message }: EachMessagePayload): Promise<void> {
    await this.consumer.commitOffsets([
      {
        topic,
        partition,
        offset: (BigInt(message.offset) + 1n).toString(),
      },
    ]);
  }
}

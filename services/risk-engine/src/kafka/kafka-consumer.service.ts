import {
  Injectable,
  OnModuleInit,
  OnModuleDestroy,
  Logger,
  Inject,
} from '@nestjs/common';
import { Consumer, Kafka, EachMessagePayload, Producer } from 'kafkajs';
import { KafkaTopics } from '@casp/shared';
import { RiskEngineService } from '../engine/risk-engine.service';
import { EvaluationContext } from '../engine/types';

/**
 * KafkaConsumerService for Risk Engine (M11)
 *
 * Subscribes to:
 *  - RFQ_CREATED       → evaluate() RFQ context → publish RISK_APPROVED or RFQ_RISK_REJECTED
 *  - WITHDRAWAL_REQUESTED → evaluate() withdrawal context → publish RISK_APPROVED or RISK_REJECTED
 *
 * Manual commit pattern: offset committed only after successful processing.
 *
 * USD value estimation:
 *   In MVP the estimatedUsdValue is derived from quoteAmount when the quote
 *   currency is a USD stablecoin (USDT/USDC/BUSD), or set to null (causing
 *   amount-limit evaluators to fail-open). Post-MVP this should call the
 *   M20 Config Service for the current exchange rate.
 */
@Injectable()
export class KafkaConsumerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KafkaConsumerService.name);
  private consumer!: Consumer;

  /** Stablecoin symbols treated as USD equivalents for amount estimation */
  private static readonly USD_STABLECOINS = new Set(['USDT', 'USDC', 'BUSD', 'DAI', 'TUSD']);

  constructor(
    @Inject('KAFKA_CLIENT') private kafka: Kafka,
    @Inject('KAFKA_PRODUCER') private producer: Producer,
    private riskEngine: RiskEngineService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.consumer = this.kafka.consumer({
      groupId: process.env.KAFKA_CONSUMER_GROUP_ID ?? 'risk-engine-group',
    });

    await this.consumer.connect();

    await this.consumer.subscribe({
      topics: [KafkaTopics.RFQ_CREATED, KafkaTopics.WITHDRAWAL_REQUESTED],
      fromBeginning: false,
    });

    await this.consumer.run({
      autoCommit: false,
      eachMessage: async (payload: EachMessagePayload) => {
        await this.dispatch(payload);
      },
    });

    this.logger.log('Risk Engine Kafka consumer connected');
  }

  async onModuleDestroy(): Promise<void> {
    await this.consumer?.disconnect();
  }

  // ─── Dispatch ─────────────────────────────────────────────────

  private async dispatch(payload: EachMessagePayload): Promise<void> {
    const { topic, message } = payload;
    if (!message.value) {
      await this.commitOffset(payload);
      return;
    }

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
        case KafkaTopics.RFQ_CREATED:
          await this.handleRfqCreated(data);
          break;
        case KafkaTopics.WITHDRAWAL_REQUESTED:
          await this.handleWithdrawalRequested(data);
          break;
        default:
          this.logger.warn(`No handler for topic: ${topic}`);
      }
      await this.commitOffset(payload);
    } catch (err) {
      this.logger.error(
        `Failed to process ${topic}: ${(err as Error).message}`,
        (err as Error).stack,
      );
      // Do not commit — will be redelivered after consumer restart
    }
  }

  // ─── RFQ Handler ──────────────────────────────────────────────

  /**
   * Evaluate an incoming RFQ against all active risk rules.
   *
   * Expected payload (from M12 RfqService):
   * {
   *   rfqId, userId, side, baseAssetId, quoteAssetId,
   *   baseAmount?, quoteAmount?, sourceChannel, timestamp
   * }
   *
   * Additional fields (kybLevel, institutionId) are not yet in the event
   * payload in MVP — they default to safe values (kybLevel=0 triggers KYB rules).
   * Post-MVP: enrich via IAM service lookup before evaluation.
   */
  private async handleRfqCreated(data: Record<string, unknown>): Promise<void> {
    const rfqId = data['rfqId'] as string;
    const userId = data['userId'] as string;

    if (!rfqId || !userId) {
      this.logger.warn('RFQ_CREATED missing rfqId or userId — skipping');
      return;
    }

    const baseSymbol = (data['baseAssetSymbol'] ?? data['baseAssetId'] ?? '') as string;
    const quoteSymbol = (data['quoteAssetSymbol'] ?? data['quoteAssetId'] ?? '') as string;
    const quoteAmount = data['quoteAmount'] as string | undefined;

    const ctx: EvaluationContext = {
      referenceType: 'RFQ',
      referenceId: rfqId,
      userId,
      institutionId: (data['institutionId'] as string) ?? null,
      baseAssetSymbol: baseSymbol,
      quoteAssetSymbol: quoteSymbol,
      side: data['side'] as 'BUY' | 'SELL' | undefined,
      baseAmount: data['baseAmount'] as string | undefined,
      quoteAmount,
      // Estimate USD value: if quote asset is a stablecoin use quoteAmount directly
      estimatedUsdValue: this.estimateUsdValue(quoteSymbol, quoteAmount),
      kybLevel: (data['kybLevel'] as number) ?? 0,
      accountCreatedAt: data['accountCreatedAt'] as string | undefined,
      timestamp: (data['timestamp'] as string) ?? new Date().toISOString(),
    };

    const result = await this.riskEngine.evaluate(ctx);

    if (result.outcome === 'APPROVED') {
      await this.publishEvent(KafkaTopics.RISK_APPROVED, {
        referenceType: 'RFQ',
        referenceId: rfqId,
        rfqId,
        userId,
        outcome: 'APPROVED',
        timestamp: new Date().toISOString(),
      });
      this.logger.log(`RFQ ${rfqId} → RISK_APPROVED`);
    } else if (result.outcome === 'REJECTED') {
      // Publish the topic M12 RFQ service consumes to mark the RFQ REJECTED_BY_RISK
      await this.publishEvent(KafkaTopics.RFQ_RISK_REJECTED, {
        rfqId,
        userId,
        riskDecisionId: null, // The persisted decision ID is not returned synchronously
        riskResult: result.violations.map((v) => v.message).join('; '),
        violations: result.violations,
        timestamp: new Date().toISOString(),
      });
      this.logger.warn(
        `RFQ ${rfqId} → RFQ_RISK_REJECTED violations=${result.violations.length}`,
      );
    } else {
      // MANUAL_REVIEW — RFQ is not auto-rejected; compliance team will action
      await this.publishEvent(KafkaTopics.RISK_MANUAL_REVIEW, {
        referenceType: 'RFQ',
        referenceId: rfqId,
        rfqId,
        userId,
        violations: result.violations,
        timestamp: new Date().toISOString(),
      });
      this.logger.warn(`RFQ ${rfqId} → RISK_MANUAL_REVIEW`);
    }
  }

  // ─── Withdrawal Handler ───────────────────────────────────────

  /**
   * Evaluate a withdrawal request against all active risk rules.
   *
   * Expected payload (from M9 Withdrawal Orchestrator or M10 Ledger):
   * {
   *   withdrawalId, userId, assetId, assetSymbol, amount,
   *   estimatedUsdValue?, timestamp
   * }
   */
  private async handleWithdrawalRequested(data: Record<string, unknown>): Promise<void> {
    const withdrawalId = data['withdrawalId'] as string;
    const userId = data['userId'] as string;

    if (!withdrawalId || !userId) {
      this.logger.warn('WITHDRAWAL_REQUESTED missing withdrawalId or userId — skipping');
      return;
    }

    const assetSymbol = (data['assetSymbol'] ?? data['assetId'] ?? '') as string;
    const amount = data['amount'] as string | undefined;

    const ctx: EvaluationContext = {
      referenceType: 'WITHDRAWAL',
      referenceId: withdrawalId,
      userId,
      institutionId: (data['institutionId'] as string) ?? null,
      assetSymbol,
      withdrawalAmount: amount,
      estimatedUsdValueWithdrawal:
        (data['estimatedUsdValue'] as string | undefined) ??
        this.estimateUsdValue(assetSymbol, amount),
      kybLevel: (data['kybLevel'] as number) ?? 0,
      timestamp: (data['timestamp'] as string) ?? new Date().toISOString(),
    };

    const result = await this.riskEngine.evaluate(ctx);

    if (result.outcome === 'APPROVED') {
      await this.publishEvent(KafkaTopics.RISK_APPROVED, {
        referenceType: 'WITHDRAWAL',
        referenceId: withdrawalId,
        withdrawalId,
        userId,
        outcome: 'APPROVED',
        timestamp: new Date().toISOString(),
      });
      this.logger.log(`Withdrawal ${withdrawalId} → RISK_APPROVED`);
    } else if (result.outcome === 'REJECTED') {
      await this.publishEvent(KafkaTopics.RISK_REJECTED, {
        referenceType: 'WITHDRAWAL',
        referenceId: withdrawalId,
        withdrawalId,
        userId,
        riskResult: result.violations.map((v) => v.message).join('; '),
        violations: result.violations,
        timestamp: new Date().toISOString(),
      });
      this.logger.warn(
        `Withdrawal ${withdrawalId} → RISK_REJECTED violations=${result.violations.length}`,
      );
    } else {
      await this.publishEvent(KafkaTopics.RISK_MANUAL_REVIEW, {
        referenceType: 'WITHDRAWAL',
        referenceId: withdrawalId,
        withdrawalId,
        userId,
        violations: result.violations,
        timestamp: new Date().toISOString(),
      });
      this.logger.warn(`Withdrawal ${withdrawalId} → RISK_MANUAL_REVIEW`);
    }
  }

  // ─── Helpers ──────────────────────────────────────────────────

  /**
   * Estimate USD value from quote/withdrawal amount.
   * Returns the amount string when the asset is a stablecoin, null otherwise.
   * Post-MVP: replace with a real pricing oracle call.
   */
  private estimateUsdValue(
    assetSymbol: string,
    amount: string | undefined,
  ): string | undefined {
    if (!amount) return undefined;
    const symbol = assetSymbol.toUpperCase();
    return KafkaConsumerService.USD_STABLECOINS.has(symbol) ? amount : undefined;
  }

  private async publishEvent(topic: string, data: object): Promise<void> {
    try {
      await this.producer.send({ topic, messages: [{ value: JSON.stringify(data) }] });
    } catch (err) {
      this.logger.error(`Kafka publish failed on ${topic}: ${(err as Error).message}`);
    }
  }

  private async commitOffset({ topic, partition, message }: EachMessagePayload): Promise<void> {
    await this.consumer.commitOffsets([
      { topic, partition, offset: (BigInt(message.offset) + 1n).toString() },
    ]);
  }
}

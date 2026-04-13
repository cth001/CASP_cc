import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { Kafka, Consumer, EachMessagePayload } from 'kafkajs';
import { DepositService } from '../deposit/deposit.service';
import { WithdrawalService } from '../withdrawal/withdrawal.service';
import {
  BlockchainTxDetectedPayload,
  BlockchainTxConfirmedPayload as DepositConfirmedPayload,
} from '../deposit/dto/deposit.dto';
import {
  RiskApprovedPayload, RiskRejectedPayload,
  BlockchainTxConfirmedPayload as WithdrawalConfirmedPayload,
} from '../withdrawal/dto/withdrawal.dto';

const TOPICS = {
  BLOCKCHAIN_TX_DETECTED:  'BLOCKCHAIN_TX_DETECTED',
  BLOCKCHAIN_TX_CONFIRMED: 'BLOCKCHAIN_TX_CONFIRMED',
  RISK_APPROVED:           'RISK_APPROVED',
  RISK_REJECTED:           'RISK_REJECTED',
} as const;

/**
 * KafkaConsumerService — M9 Fund Operations
 *
 * Topics consumed:
 *   BLOCKCHAIN_TX_DETECTED  (from M8) → DepositService.handleTxDetected
 *   BLOCKCHAIN_TX_CONFIRMED (from M8) → DepositService.handleTxConfirmed
 *                                     → WithdrawalService.handleTxConfirmed (OUTBOUND)
 *   RISK_APPROVED           (from M11) → WithdrawalService.handleRiskApproved
 *   RISK_REJECTED           (from M11) → WithdrawalService.handleRiskRejected
 */
@Injectable()
export class KafkaConsumerService implements OnApplicationShutdown {
  private readonly logger = new Logger(KafkaConsumerService.name);
  private consumer: Consumer | null = null;

  constructor(
    private readonly depositService: DepositService,
    private readonly withdrawalService: WithdrawalService,
  ) {}

  async onModuleInit(): Promise<void> {
    const kafka = new Kafka({
      clientId: `${process.env.KAFKA_CLIENT_ID ?? 'fund-ops-service'}-consumer`,
      brokers: (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(','),
      retry: { retries: 5 },
    });

    this.consumer = kafka.consumer({
      groupId: process.env.KAFKA_CONSUMER_GROUP_ID ?? 'fund-ops-group',
    });

    await this.consumer.connect();
    await this.consumer.subscribe({
      topics: Object.values(TOPICS),
      fromBeginning: false,
    });

    await this.consumer.run({
      autoCommit: false,
      eachMessage: async (payload: EachMessagePayload) => {
        await this.dispatch(payload);
        await this.consumer!.commitOffsets([{
          topic: payload.topic,
          partition: payload.partition,
          offset: String(BigInt(payload.message.offset) + 1n),
        }]);
      },
    });

    this.logger.log('Fund Ops Kafka consumer started');
  }

  async onApplicationShutdown(): Promise<void> {
    await this.consumer?.disconnect();
  }

  private async dispatch({ topic, message }: EachMessagePayload): Promise<void> {
    if (!message.value) return;
    const raw = JSON.parse(message.value.toString());

    try {
      switch (topic) {
        case TOPICS.BLOCKCHAIN_TX_DETECTED:
          await this.depositService.handleTxDetected(raw as BlockchainTxDetectedPayload);
          break;
        case TOPICS.BLOCKCHAIN_TX_CONFIRMED: {
          const payload = raw as DepositConfirmedPayload & WithdrawalConfirmedPayload;
          // Both deposit and withdrawal services check direction internally
          await Promise.all([
            this.depositService.handleTxConfirmed(payload),
            this.withdrawalService.handleTxConfirmed(payload),
          ]);
          break;
        }
        case TOPICS.RISK_APPROVED:
          if ((raw as RiskApprovedPayload).requestType === 'WITHDRAWAL') {
            await this.withdrawalService.handleRiskApproved(raw as RiskApprovedPayload);
          }
          break;
        case TOPICS.RISK_REJECTED:
          if ((raw as RiskRejectedPayload).requestType === 'WITHDRAWAL') {
            await this.withdrawalService.handleRiskRejected(raw as RiskRejectedPayload);
          }
          break;
        default:
          this.logger.warn(`Unhandled topic: ${topic}`);
      }
    } catch (err) {
      this.logger.error(`Error processing ${topic}: ${(err as Error).message}`, (err as Error).stack);
      throw err; // prevent offset commit → redelivery
    }
  }
}

import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { Kafka, Consumer, EachMessagePayload } from 'kafkajs';
import { KafkaTopics } from '@casp/shared';
import { OrderService } from '../order/order.service';
import {
  AuthorizationConfirmedPayload, ExecutionFilledPayload, ExecutionFailedPayload,
} from '../order/dto/order.dto';

/**
 * OMS Kafka Consumer
 *
 * Topics consumed:
 *  - AUTHORIZATION_CONFIRMED → createFromAuthorization (entry point for order creation)
 *  - EXECUTION_FILLED        → handleExecutionFilled   (LP fill updates + settlement)
 *  - EXECUTION_FAILED        → handleExecutionFailed   (LP failure → release frozen + FAILED)
 *
 * Each message is committed only after successful processing. If processing throws,
 * the consumer will retry (subject to Kafka retry config). This ensures at-least-once
 * delivery — handlers use DB idempotency guards to safely handle duplicates.
 */
@Injectable()
export class KafkaConsumerService implements OnApplicationShutdown {
  private readonly logger = new Logger(KafkaConsumerService.name);
  private consumer: Consumer | null = null;

  constructor(private readonly orderService: OrderService) {}

  async onModuleInit(): Promise<void> {
    const kafka = new Kafka({
      clientId: `${process.env.KAFKA_CLIENT_ID ?? 'oms-service'}-consumer`,
      brokers: (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(','),
      retry: { retries: 5 },
    });

    this.consumer = kafka.consumer({
      groupId: process.env.KAFKA_CONSUMER_GROUP_ID ?? 'oms-service-group',
    });

    await this.consumer.connect();

    await this.consumer.subscribe({
      topics: [
        KafkaTopics.AUTHORIZATION_CONFIRMED,
        KafkaTopics.EXECUTION_FILLED,
        KafkaTopics.EXECUTION_FAILED,
      ],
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

    this.logger.log('OMS Kafka consumer started');
  }

  async onApplicationShutdown(): Promise<void> {
    await this.consumer?.disconnect();
  }

  // ── Dispatcher ────────────────────────────────────────────────

  private async dispatch({ topic, message }: EachMessagePayload): Promise<void> {
    if (!message.value) return;
    const raw = message.value.toString();

    try {
      switch (topic) {
        case KafkaTopics.AUTHORIZATION_CONFIRMED:
          await this.handleAuthorizationConfirmed(JSON.parse(raw) as AuthorizationConfirmedPayload);
          break;
        case KafkaTopics.EXECUTION_FILLED:
          await this.handleExecutionFilled(JSON.parse(raw) as ExecutionFilledPayload);
          break;
        case KafkaTopics.EXECUTION_FAILED:
          await this.handleExecutionFailed(JSON.parse(raw) as ExecutionFailedPayload);
          break;
        default:
          this.logger.warn(`Unhandled topic: ${topic}`);
      }
    } catch (err) {
      this.logger.error(`Error processing ${topic}: ${(err as Error).message}`, (err as Error).stack);
      // Re-throw to prevent offset commit → message will be redelivered
      throw err;
    }
  }

  // ── Handlers ──────────────────────────────────────────────────

  private async handleAuthorizationConfirmed(payload: AuthorizationConfirmedPayload): Promise<void> {
    this.logger.log(
      `AUTHORIZATION_CONFIRMED: ref=${payload.referenceId} authId=${payload.authorizationId}`,
    );
    await this.orderService.createFromAuthorization(payload);
  }

  private async handleExecutionFilled(payload: ExecutionFilledPayload): Promise<void> {
    this.logger.log(
      `EXECUTION_FILLED: orderId=${payload.orderId} isComplete=${payload.isComplete}`,
    );
    await this.orderService.handleExecutionFilled(payload);
  }

  private async handleExecutionFailed(payload: ExecutionFailedPayload): Promise<void> {
    this.logger.warn(`EXECUTION_FAILED: orderId=${payload.orderId} reason=${payload.reason}`);
    await this.orderService.handleExecutionFailed(payload);
  }
}

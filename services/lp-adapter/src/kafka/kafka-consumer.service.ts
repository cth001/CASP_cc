import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { Kafka, Consumer, EachMessagePayload } from 'kafkajs';
import { ExecutionService } from '../execution/execution.service';
import { ExecutionSubmittedPayload } from '../execution/dto/execution.dto';

const TOPICS = {
  EXECUTION_SUBMITTED: 'EXECUTION_SUBMITTED',
} as const;

/**
 * KafkaConsumerService — M15 LP Adapter
 *
 * Topics consumed:
 *   - EXECUTION_SUBMITTED (from M14 OMS): triggers LP routing for a new order
 *
 * Offset is committed only after successful processing (manual commit).
 * If processing throws, the offset is NOT committed → message redelivered.
 * ExecutionService uses an idempotency guard (UNIQUE index on order_id for
 * active executions) to safely handle duplicate deliveries.
 */
@Injectable()
export class KafkaConsumerService implements OnApplicationShutdown {
  private readonly logger = new Logger(KafkaConsumerService.name);
  private consumer: Consumer | null = null;

  constructor(private readonly executionService: ExecutionService) {}

  async onModuleInit(): Promise<void> {
    const kafka = new Kafka({
      clientId: `${process.env.KAFKA_CLIENT_ID ?? 'lp-adapter'}-consumer`,
      brokers: (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(','),
      retry: { retries: 5 },
    });

    this.consumer = kafka.consumer({
      groupId: process.env.KAFKA_CONSUMER_GROUP_ID ?? 'lp-adapter-group',
    });

    await this.consumer.connect();

    await this.consumer.subscribe({
      topics: [TOPICS.EXECUTION_SUBMITTED],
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

    this.logger.log('LP Adapter Kafka consumer started — listening for EXECUTION_SUBMITTED');
  }

  async onApplicationShutdown(): Promise<void> {
    await this.consumer?.disconnect();
  }

  // ── Dispatcher ────────────────────────────────────────────────────────────────

  private async dispatch({ topic, message }: EachMessagePayload): Promise<void> {
    if (!message.value) return;
    const raw = message.value.toString();

    try {
      switch (topic) {
        case TOPICS.EXECUTION_SUBMITTED:
          await this.executionService.handleExecutionSubmitted(
            JSON.parse(raw) as ExecutionSubmittedPayload,
          );
          break;
        default:
          this.logger.warn(`Unhandled topic: ${topic}`);
      }
    } catch (err) {
      this.logger.error(
        `Error processing ${topic}: ${(err as Error).message}`,
        (err as Error).stack,
      );
      // Re-throw to prevent offset commit — message will be redelivered
      throw err;
    }
  }
}

import { Injectable, Logger, Inject, OnModuleInit } from '@nestjs/common';
import { Producer } from 'kafkajs';
import { LpExecutionRow } from '../execution/dto/execution.dto';
import { ExecutionService } from '../execution/execution.service';

// Kafka topic constants (mirrors @casp/shared KafkaTopics)
const TOPICS = {
  EXECUTION_FILLED: 'EXECUTION_FILLED',
  EXECUTION_FAILED: 'EXECUTION_FAILED',
} as const;

/**
 * KafkaProducerService — M15 LP Adapter
 *
 * Publishes execution outcomes back to M14 OMS:
 *   - EXECUTION_FILLED  (isComplete=false → PARTIALLY_FILLED in OMS)
 *   - EXECUTION_FILLED  (isComplete=true  → FILLED → settle in OMS)
 *   - EXECUTION_FAILED                    → FAILED + release frozen in OMS
 *
 * Also wires itself into ExecutionService via setPublishCallbacks() so that
 * ExecutionService can publish without a circular module dependency.
 */
@Injectable()
export class KafkaProducerService implements OnModuleInit {
  private readonly logger = new Logger(KafkaProducerService.name);

  constructor(
    @Inject('KAFKA_PRODUCER') private readonly producer: Producer,
    private readonly executionService: ExecutionService,
  ) {}

  onModuleInit(): void {
    // Wire publish callbacks into ExecutionService (avoids circular injection)
    this.executionService.setPublishCallbacks(
      this.publishExecutionFilled.bind(this),
      this.publishExecutionFailed.bind(this),
    );
  }

  async publishExecutionFilled(row: LpExecutionRow, isComplete: boolean): Promise<void> {
    await this.send(TOPICS.EXECUTION_FILLED, row.order_id, {
      orderId: row.order_id,
      lpOrderId: row.lp_order_id,
      lpName: row.lp_name,
      filledBaseAmount: row.filled_base_amount,
      filledQuoteAmount: row.filled_quote_amount,
      isComplete,
      timestamp: new Date().toISOString(),
    });
  }

  async publishExecutionFailed(row: LpExecutionRow, reason: string): Promise<void> {
    await this.send(TOPICS.EXECUTION_FAILED, row.order_id, {
      orderId: row.order_id,
      lpOrderId: row.lp_order_id ?? undefined,
      reason,
      timestamp: new Date().toISOString(),
    });
  }

  private async send(topic: string, key: string, payload: unknown): Promise<void> {
    try {
      await this.producer.send({
        topic,
        messages: [{
          key,
          value: JSON.stringify(payload),
          headers: { source: 'lp-adapter', version: '1' },
        }],
      });
      this.logger.debug(`Published ${topic} key=${key}`);
    } catch (err) {
      this.logger.error(`Failed to publish ${topic}: ${(err as Error).message}`);
    }
  }
}

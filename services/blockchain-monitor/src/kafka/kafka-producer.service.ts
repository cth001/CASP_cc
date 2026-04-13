import { Injectable, Logger, Inject, OnModuleInit } from '@nestjs/common';
import { Producer } from 'kafkajs';
import { MonitorService } from '../monitor/monitor.service';
import { BlockchainTxDetectedPayload, BlockchainTxConfirmedPayload } from '../monitor/dto/monitor.dto';

const TOPICS = {
  BLOCKCHAIN_TX_DETECTED:  'BLOCKCHAIN_TX_DETECTED',
  BLOCKCHAIN_TX_CONFIRMED: 'BLOCKCHAIN_TX_CONFIRMED',
} as const;

@Injectable()
export class KafkaProducerService implements OnModuleInit {
  private readonly logger = new Logger(KafkaProducerService.name);

  constructor(
    @Inject('KAFKA_PRODUCER') private readonly producer: Producer,
    private readonly monitorService: MonitorService,
  ) {}

  onModuleInit(): void {
    this.monitorService.setPublishCallbacks(
      this.publishTxDetected.bind(this),
      this.publishTxConfirmed.bind(this),
    );
  }

  async publishTxDetected(payload: BlockchainTxDetectedPayload): Promise<void> {
    await this.send(TOPICS.BLOCKCHAIN_TX_DETECTED, payload.txHash, payload);
  }

  async publishTxConfirmed(payload: BlockchainTxConfirmedPayload): Promise<void> {
    await this.send(TOPICS.BLOCKCHAIN_TX_CONFIRMED, payload.txHash, payload);
  }

  private async send(topic: string, key: string, payload: unknown): Promise<void> {
    try {
      await this.producer.send({
        topic,
        messages: [{ key, value: JSON.stringify(payload), headers: { source: 'blockchain-monitor', version: '1' } }],
      });
      this.logger.debug(`Published ${topic} key=${key}`);
    } catch (err) {
      this.logger.error(`Failed to publish ${topic}: ${(err as Error).message}`);
    }
  }
}

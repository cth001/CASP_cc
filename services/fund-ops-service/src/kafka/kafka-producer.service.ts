import { Injectable, Logger, Inject, OnModuleInit } from '@nestjs/common';
import { Producer } from 'kafkajs';
import { DepositService } from '../deposit/deposit.service';
import { WithdrawalService } from '../withdrawal/withdrawal.service';

const TOPICS = {
  WITHDRAWAL_REQUESTED: 'WITHDRAWAL_REQUESTED',
  DEPOSIT_CREDITED:     'DEPOSIT_CREDITED',
  WITHDRAWAL_SETTLED:   'WITHDRAWAL_SETTLED',
  WITHDRAWAL_FAILED:    'WITHDRAWAL_FAILED',
} as const;

@Injectable()
export class KafkaProducerService implements OnModuleInit {
  private readonly logger = new Logger(KafkaProducerService.name);

  constructor(
    @Inject('KAFKA_PRODUCER') private readonly producer: Producer,
    private readonly depositService: DepositService,
    private readonly withdrawalService: WithdrawalService,
  ) {}

  onModuleInit(): void {
    this.depositService.setPublishCallbacks(
      this.publishDepositCredited.bind(this),
    );
    this.withdrawalService.setPublishCallbacks(
      this.publishWithdrawalRequested.bind(this),
      this.publishWithdrawalSettled.bind(this),
    );
  }

  async publishWithdrawalRequested(payload: any): Promise<void> {
    await this.send(TOPICS.WITHDRAWAL_REQUESTED, payload.withdrawalId, payload);
  }

  async publishDepositCredited(payload: any): Promise<void> {
    await this.send(TOPICS.DEPOSIT_CREDITED, payload.depositId, payload);
  }

  async publishWithdrawalSettled(payload: any): Promise<void> {
    await this.send(TOPICS.WITHDRAWAL_SETTLED, payload.withdrawalId, payload);
  }

  private async send(topic: string, key: string, payload: unknown): Promise<void> {
    try {
      await this.producer.send({
        topic,
        messages: [{ key, value: JSON.stringify(payload), headers: { source: 'fund-ops-service', version: '1' } }],
      });
      this.logger.debug(`Published ${topic} key=${key}`);
    } catch (err) {
      this.logger.error(`Failed to publish ${topic}: ${(err as Error).message}`);
    }
  }
}

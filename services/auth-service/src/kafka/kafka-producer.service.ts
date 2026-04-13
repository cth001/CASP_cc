import { Injectable, Logger, Inject } from '@nestjs/common';
import { Producer } from 'kafkajs';
import { KafkaTopics } from '@casp/shared';

@Injectable()
export class KafkaProducerService {
  private readonly logger = new Logger(KafkaProducerService.name);

  constructor(@Inject('KAFKA_PRODUCER') private readonly producer: Producer) {}

  // ── AUTHORIZATION_CONFIRMED ───────────────────────────────────────────────

  async publishAuthorizationConfirmed(
    authorizationId: string,
    referenceId: string,
    referenceType: string,
    userId: string,
    institutionId: string | null,
  ): Promise<void> {
    const payload = {
      authorizationId,
      referenceId,
      referenceType,
      userId,
      institutionId,
      confirmedAt: new Date().toISOString(),
      timestamp: new Date().toISOString(),
    };

    try {
      await this.producer.send({
        topic: KafkaTopics.AUTHORIZATION_CONFIRMED,
        messages: [
          {
            key: referenceId,          // partitioned by reference so M12 sees ordered events
            value: JSON.stringify(payload),
            headers: { source: 'auth-service', version: '1' },
          },
        ],
      });
      this.logger.debug(`Published AUTHORIZATION_CONFIRMED for ref=${referenceId}`);
    } catch (err) {
      this.logger.error(
        `Failed to publish AUTHORIZATION_CONFIRMED for ${authorizationId}: ${(err as Error).message}`,
      );
    }
  }

  // ── AUTHORIZATION_DENIED ──────────────────────────────────────────────────

  async publishAuthorizationDenied(
    authorizationId: string,
    referenceId: string,
    referenceType: string,
    userId: string,
    institutionId: string | null,
    reason: string,
  ): Promise<void> {
    const payload = {
      authorizationId,
      referenceId,
      referenceType,
      userId,
      institutionId,
      reason,
      deniedAt: new Date().toISOString(),
      timestamp: new Date().toISOString(),
    };

    try {
      await this.producer.send({
        topic: KafkaTopics.AUTHORIZATION_DENIED,
        messages: [
          {
            key: referenceId,
            value: JSON.stringify(payload),
            headers: { source: 'auth-service', version: '1' },
          },
        ],
      });
      this.logger.debug(`Published AUTHORIZATION_DENIED for ref=${referenceId} reason=${reason}`);
    } catch (err) {
      this.logger.error(
        `Failed to publish AUTHORIZATION_DENIED for ${authorizationId}: ${(err as Error).message}`,
      );
    }
  }

  // ── AUTHORIZATION_EXPIRED ─────────────────────────────────────────────────

  async publishAuthorizationExpired(
    authorizationId: string,
    referenceId: string,
    referenceType: string,
    userId: string,
    institutionId: string | null,
  ): Promise<void> {
    const payload = {
      authorizationId,
      referenceId,
      referenceType,
      userId,
      institutionId,
      expiredAt: new Date().toISOString(),
      timestamp: new Date().toISOString(),
    };

    try {
      await this.producer.send({
        topic: KafkaTopics.AUTHORIZATION_EXPIRED,
        messages: [
          {
            key: referenceId,
            value: JSON.stringify(payload),
            headers: { source: 'auth-service', version: '1' },
          },
        ],
      });
      this.logger.debug(`Published AUTHORIZATION_EXPIRED for ref=${referenceId}`);
    } catch (err) {
      this.logger.error(
        `Failed to publish AUTHORIZATION_EXPIRED for ${authorizationId}: ${(err as Error).message}`,
      );
    }
  }
}

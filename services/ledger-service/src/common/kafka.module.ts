import { Module, Global, OnModuleDestroy, Inject } from '@nestjs/common';
import { Kafka, Producer, Consumer } from 'kafkajs';

const BROKERS = () =>
  (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(',');

@Global()
@Module({
  providers: [
    {
      provide: 'KAFKA_PRODUCER',
      useFactory: async (): Promise<Producer> => {
        const kafka = new Kafka({ clientId: 'ledger-service', brokers: BROKERS() });
        const producer = kafka.producer({
          transactionalId: undefined, // non-transactional for now; idempotency handled at DB level
        });
        await producer.connect();
        return producer;
      },
    },
    {
      provide: 'KAFKA_CLIENT',
      useFactory: (): Kafka =>
        new Kafka({ clientId: 'ledger-service-consumer', brokers: BROKERS() }),
    },
  ],
  exports: ['KAFKA_PRODUCER', 'KAFKA_CLIENT'],
})
export class KafkaModule implements OnModuleDestroy {
  constructor(@Inject('KAFKA_PRODUCER') private producer: Producer) {}

  async onModuleDestroy() {
    await this.producer.disconnect();
  }
}

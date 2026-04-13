import { Module, Global, OnModuleDestroy, Inject } from '@nestjs/common';
import { Kafka, Producer } from 'kafkajs';

@Global()
@Module({
  providers: [
    {
      provide: 'KAFKA_PRODUCER',
      useFactory: async (): Promise<Producer> => {
        const kafka = new Kafka({
          clientId: 'rfq-service',
          brokers: (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(','),
        });
        const producer = kafka.producer();
        await producer.connect();
        return producer;
      },
    },
    {
      provide: 'KAFKA_CLIENT',
      useFactory: (): Kafka =>
        new Kafka({
          clientId: 'rfq-service-consumer',
          brokers: (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(','),
        }),
    },
  ],
  exports: ['KAFKA_PRODUCER', 'KAFKA_CLIENT'],
})
export class KafkaModule implements OnModuleDestroy {
  constructor(@Inject('KAFKA_PRODUCER') private producer: Producer) {}
  async onModuleDestroy() { await this.producer.disconnect(); }
}

import { Module, Global, OnModuleDestroy, Inject } from '@nestjs/common';
import { Kafka, Producer } from 'kafkajs';

@Global()
@Module({
  providers: [
    {
      provide: 'KAFKA_PRODUCER',
      useFactory: async (): Promise<Producer> => {
        const kafka = new Kafka({
          clientId: 'iam-service',
          brokers: (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(','),
        });
        const producer = kafka.producer();
        await producer.connect();
        return producer;
      },
    },
  ],
  exports: ['KAFKA_PRODUCER'],
})
export class KafkaModule implements OnModuleDestroy {
  constructor(@Inject('KAFKA_PRODUCER') private producer: Producer) {}

  async onModuleDestroy() {
    await this.producer.disconnect();
  }
}

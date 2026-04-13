import { Module, Global, OnApplicationShutdown, Inject } from '@nestjs/common';
import { Kafka, Producer } from 'kafkajs';

@Global()
@Module({
  providers: [
    {
      provide: 'KAFKA_PRODUCER',
      useFactory: async (): Promise<Producer> => {
        const kafka = new Kafka({
          clientId: process.env.KAFKA_CLIENT_ID ?? 'auth-service',
          brokers: (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(','),
          retry: { retries: 5 },
        });
        const producer = kafka.producer({
          allowAutoTopicCreation: false,
          idempotent: true,
        });
        await producer.connect();
        return producer;
      },
    },
  ],
  exports: ['KAFKA_PRODUCER'],
})
export class KafkaModule implements OnApplicationShutdown {
  constructor(@Inject('KAFKA_PRODUCER') private readonly producer: Producer) {}

  async onApplicationShutdown(): Promise<void> {
    await this.producer.disconnect();
  }
}

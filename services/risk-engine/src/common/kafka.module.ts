import { Module, Global } from '@nestjs/common';
import { Kafka, Producer, Partitioners } from 'kafkajs';

@Global()
@Module({
  providers: [
    {
      provide: 'KAFKA_CLIENT',
      useFactory: () =>
        new Kafka({
          clientId: process.env.KAFKA_CLIENT_ID ?? 'risk-engine',
          brokers: (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(','),
        }),
    },
    {
      provide: 'KAFKA_PRODUCER',
      useFactory: async (kafka: Kafka): Promise<Producer> => {
        const producer = kafka.producer({
          createPartitioner: Partitioners.DefaultPartitioner,
          allowAutoTopicCreation: false,
        });
        await producer.connect();
        return producer;
      },
      inject: ['KAFKA_CLIENT'],
    },
  ],
  exports: ['KAFKA_CLIENT', 'KAFKA_PRODUCER'],
})
export class KafkaModule {}

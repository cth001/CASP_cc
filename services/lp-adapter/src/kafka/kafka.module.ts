import { Module } from '@nestjs/common';
import { Kafka } from 'kafkajs';
import { ExecutionModule } from '../execution/execution.module';
import { KafkaConsumerService } from './kafka-consumer.service';
import { KafkaProducerService } from './kafka-producer.service';

@Module({
  imports: [ExecutionModule],
  providers: [
    {
      provide: 'KAFKA_PRODUCER',
      useFactory: async () => {
        const kafka = new Kafka({
          clientId: process.env.KAFKA_CLIENT_ID ?? 'lp-adapter',
          brokers: (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(','),
          retry: { retries: 5 },
        });
        const producer = kafka.producer();
        await producer.connect();
        return producer;
      },
    },
    KafkaConsumerService,
    KafkaProducerService,
  ],
})
export class KafkaModule {}

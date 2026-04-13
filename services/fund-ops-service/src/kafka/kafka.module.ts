import { Module } from '@nestjs/common';
import { Kafka } from 'kafkajs';
import { FundOpsModule } from '../deposit/deposit.module';
import { KafkaConsumerService } from './kafka-consumer.service';
import { KafkaProducerService } from './kafka-producer.service';

@Module({
  imports: [FundOpsModule],
  providers: [
    {
      provide: 'KAFKA_PRODUCER',
      useFactory: async () => {
        const kafka = new Kafka({
          clientId: process.env.KAFKA_CLIENT_ID ?? 'fund-ops-service',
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

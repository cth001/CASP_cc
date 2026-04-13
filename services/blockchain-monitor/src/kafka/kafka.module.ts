import { Module } from '@nestjs/common';
import { Kafka } from 'kafkajs';
import { MonitorModule } from '../monitor/monitor.module';
import { KafkaProducerService } from './kafka-producer.service';

@Module({
  imports: [MonitorModule],
  providers: [
    {
      provide: 'KAFKA_PRODUCER',
      useFactory: async () => {
        const kafka = new Kafka({
          clientId: process.env.KAFKA_CLIENT_ID ?? 'blockchain-monitor',
          brokers: (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(','),
          retry: { retries: 5 },
        });
        const producer = kafka.producer();
        await producer.connect();
        return producer;
      },
    },
    KafkaProducerService,
  ],
})
export class KafkaModule {}

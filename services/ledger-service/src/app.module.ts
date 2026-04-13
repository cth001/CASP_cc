import { Module } from '@nestjs/common';
import { ConfigModule as NestConfigModule } from '@nestjs/config';
import { DatabaseModule } from './common/database.module';
import { KafkaModule } from './common/kafka.module';
import { LedgerModule } from './ledger/ledger.module';
import { KafkaConsumerModule } from './kafka/kafka-consumer.module';

@Module({
  imports: [
    NestConfigModule.forRoot({ isGlobal: true }),
    DatabaseModule,
    KafkaModule,
    LedgerModule,
    KafkaConsumerModule,
  ],
})
export class AppModule {}

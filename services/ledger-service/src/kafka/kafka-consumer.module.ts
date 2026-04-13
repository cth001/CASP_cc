import { Module } from '@nestjs/common';
import { KafkaConsumerService } from './kafka-consumer.service';
import { LedgerModule } from '../ledger/ledger.module';

@Module({
  imports: [LedgerModule],
  providers: [KafkaConsumerService],
})
export class KafkaConsumerModule {}

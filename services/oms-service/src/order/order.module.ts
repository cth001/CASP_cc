import { Module } from '@nestjs/common';
import { OrderController } from './order.controller';
import { OrderService } from './order.service';
import { LedgerClientService } from '../common/ledger-client.service';
import { RfqClientService } from '../common/rfq-client.service';
import { KafkaProducerService } from '../kafka/kafka-producer.service';

@Module({
  controllers: [OrderController],
  providers: [OrderService, LedgerClientService, RfqClientService, KafkaProducerService],
  exports: [OrderService],
})
export class OrderModule {}

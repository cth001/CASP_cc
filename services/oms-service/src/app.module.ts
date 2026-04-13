import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { DatabaseModule } from './common/database.module';
import { KafkaModule } from './common/kafka.module';
import { AuthGuard } from './common/guards/auth.guard';
import { OrderModule } from './order/order.module';
import { KafkaConsumerService } from './kafka/kafka-consumer.service';

@Module({
  imports: [DatabaseModule, KafkaModule, OrderModule],
  providers: [
    { provide: APP_GUARD, useClass: AuthGuard },
    KafkaConsumerService,
  ],
})
export class AppModule {}

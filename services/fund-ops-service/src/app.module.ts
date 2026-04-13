import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { FundOpsModule } from './deposit/deposit.module';
import { KafkaModule } from './kafka/kafka.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    FundOpsModule,
    KafkaModule,
  ],
})
export class AppModule {}

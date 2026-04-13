import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { MonitorModule } from './monitor/monitor.module';
import { KafkaModule } from './kafka/kafka.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    MonitorModule,
    KafkaModule,
  ],
})
export class AppModule {}

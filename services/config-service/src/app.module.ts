import { Module } from '@nestjs/common';
import { ConfigModule as NestConfigModule } from '@nestjs/config';
import { ConfigModule } from './config/config.module';
import { FeatureFlagModule } from './feature-flag/feature-flag.module';
import { SystemModeModule } from './system-mode/system-mode.module';
import { DatabaseModule } from './common/database.module';
import { KafkaModule } from './common/kafka.module';

@Module({
  imports: [
    // Load .env
    NestConfigModule.forRoot({ isGlobal: true }),
    // Database connection
    DatabaseModule,
    // Kafka producer/consumer
    KafkaModule,
    // Domain modules
    ConfigModule,
    FeatureFlagModule,
    SystemModeModule,
  ],
})
export class AppModule {}

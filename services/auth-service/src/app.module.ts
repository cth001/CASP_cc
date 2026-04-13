import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { DatabaseModule } from './common/database.module';
import { RedisModule } from './common/redis.module';
import { KafkaModule } from './common/kafka.module';
import { AuthGuard } from './common/guards/auth.guard';
import { AuthorizationModule } from './authorization/authorization.module';
import { AuthorizationExpiryScheduler } from './scheduler/authorization-expiry.scheduler';

@Module({
  imports: [
    ScheduleModule.forRoot(),
    DatabaseModule,
    RedisModule,
    KafkaModule,
    AuthorizationModule,
  ],
  providers: [
    { provide: APP_GUARD, useClass: AuthGuard },
    AuthorizationExpiryScheduler,
  ],
})
export class AppModule {}

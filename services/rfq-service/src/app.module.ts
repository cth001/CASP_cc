import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';

import { DatabaseModule } from './common/database.module';
import { RedisModule } from './common/redis.module';
import { KafkaModule } from './common/kafka.module';

import { RfqModule } from './rfq/rfq.module';
import { QuoteModule } from './quote/quote.module';

import { AuthGuard } from './common/guards/auth.guard';
import { QuoteExpiryScheduler } from './scheduler/quote-expiry.scheduler';
import { KafkaConsumerService } from './kafka/kafka-consumer.service';

/**
 * AppModule for RFQ Service (M12)
 *
 * Module layout:
 *  - RfqModule   → RfqController + RfqService (exported)
 *  - QuoteModule → QuoteController + QuoteService (exported), imports RfqModule
 *  - ScheduleModule.forRoot() registers the @Cron decorator infrastructure
 *  - QuoteExpiryScheduler lives here so it initialises with the app
 *  - KafkaConsumerService lives here so it starts consuming on app init
 *
 * QuoteService and RfqService are resolved from their respective exported modules,
 * so no duplicate providers needed.
 */
@Module({
  imports: [
    ScheduleModule.forRoot(),
    DatabaseModule,
    RedisModule,
    KafkaModule,
    RfqModule,
    QuoteModule, // exports QuoteService; internally imports RfqModule
  ],
  providers: [
    // Global auth guard applied to every route
    {
      provide: APP_GUARD,
      useClass: AuthGuard,
    },
    // Cron scheduler — depends on QuoteService (resolved from QuoteModule)
    QuoteExpiryScheduler,
    // Kafka consumer — depends on QuoteService + RfqService (resolved from modules)
    KafkaConsumerService,
  ],
})
export class AppModule {}

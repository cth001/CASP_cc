import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';

import { DatabaseModule } from './common/database.module';
import { RedisModule } from './common/redis.module';
import { KafkaModule } from './common/kafka.module';

import { EngineModule } from './engine/engine.module';
import { RulesModule } from './rules/rules.module';
import { DecisionsModule } from './decisions/decisions.module';

import { AuthGuard } from './common/guards/auth.guard';
import { KafkaConsumerService } from './kafka/kafka-consumer.service';

/**
 * AppModule for Risk Engine (M11)
 *
 * Module graph:
 *   EngineModule   → RiskEngineService + all 8 evaluators
 *   RulesModule    → RulesService (imports EngineModule for cache invalidation)
 *   DecisionsModule → DecisionsService (read-only audit queries)
 *   KafkaConsumerService — top-level so it starts with the app;
 *     depends on KafkaModule (KAFKA_CLIENT, KAFKA_PRODUCER) and
 *     EngineModule (RiskEngineService), both resolved from their exports.
 */
@Module({
  imports: [
    DatabaseModule,
    RedisModule,
    KafkaModule,
    EngineModule,
    RulesModule,
    DecisionsModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: AuthGuard,
    },
    // Kafka consumer lives at app level so it initialises on app start
    KafkaConsumerService,
  ],
})
export class AppModule {}

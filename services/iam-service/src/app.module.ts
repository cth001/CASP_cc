import { Module } from '@nestjs/common';
import { ConfigModule as NestConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { DatabaseModule } from './common/database.module';
import { RedisModule } from './common/redis.module';
import { KafkaModule } from './common/kafka.module';
import { AuthModule } from './auth/auth.module';
import { MfaModule } from './mfa/mfa.module';
import { RbacModule } from './rbac/rbac.module';
import { InstitutionModule } from './institution/institution.module';
import { IpAllowlistModule } from './ip-allowlist/ip-allowlist.module';
import { ApiKeyModule } from './api-key/api-key.module';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';

@Module({
  imports: [
    NestConfigModule.forRoot({ isGlobal: true }),
    DatabaseModule,
    RedisModule,
    KafkaModule,
    AuthModule,
    MfaModule,
    RbacModule,
    InstitutionModule,
    IpAllowlistModule,
    ApiKeyModule,
  ],
  providers: [
    // Apply JwtAuthGuard globally; routes use @Public() to opt out
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
  ],
})
export class AppModule {}

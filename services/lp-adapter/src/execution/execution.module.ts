import { Module } from '@nestjs/common';
import { Pool } from 'pg';
import { ProvidersModule } from '../providers/providers.module';
import { ExecutionService } from './execution.service';

@Module({
  imports: [ProvidersModule],
  providers: [
    {
      provide: 'DB_POOL',
      useFactory: () =>
        new Pool({
          host:     process.env.DB_HOST     ?? 'localhost',
          port:     parseInt(process.env.DB_PORT ?? '5432', 10),
          database: process.env.DB_NAME     ?? 'casp_lp_adapter',
          user:     process.env.DB_USER     ?? 'casp',
          password: process.env.DB_PASSWORD ?? 'casp_secret',
          max: 10,
        }),
    },
    ExecutionService,
  ],
  exports: [ExecutionService],
})
export class ExecutionModule {}

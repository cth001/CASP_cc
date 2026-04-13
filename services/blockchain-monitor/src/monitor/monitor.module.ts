import { Module } from '@nestjs/common';
import { Pool } from 'pg';
import { AddressClientService } from '../common/address-client.service';
import { MonitorService } from './monitor.service';
import { MonitorScheduler } from '../scheduler/monitor.scheduler';

@Module({
  providers: [
    {
      provide: 'DB_POOL',
      useFactory: () =>
        new Pool({
          host:     process.env.DB_HOST     ?? 'localhost',
          port:     parseInt(process.env.DB_PORT ?? '5432', 10),
          database: process.env.DB_NAME     ?? 'casp_blockchain_monitor',
          user:     process.env.DB_USER     ?? 'casp',
          password: process.env.DB_PASSWORD ?? 'casp_secret',
          max: 10,
        }),
    },
    AddressClientService,
    MonitorService,
    MonitorScheduler,
  ],
  exports: [MonitorService],
})
export class MonitorModule {}

import { Module } from '@nestjs/common';
import { Pool } from 'pg';
import { FireblocksClientService } from '../common/fireblocks-client.service';
import { AddressService } from './address.service';
import { AddressController } from './address.controller';

@Module({
  providers: [
    {
      provide: 'DB_POOL',
      useFactory: () =>
        new Pool({
          host:     process.env.DB_HOST     ?? 'localhost',
          port:     parseInt(process.env.DB_PORT ?? '5432', 10),
          database: process.env.DB_NAME     ?? 'casp_deposit_address',
          user:     process.env.DB_USER     ?? 'casp',
          password: process.env.DB_PASSWORD ?? 'casp_secret',
          max: 10,
        }),
    },
    FireblocksClientService,
    AddressService,
  ],
  controllers: [AddressController],
  exports: [AddressService],
})
export class AddressModule {}

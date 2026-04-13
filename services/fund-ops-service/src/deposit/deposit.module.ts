import { Module } from '@nestjs/common';
import { Pool } from 'pg';
import { LedgerClientService } from '../common/ledger-client.service';
import { FireblocksClientService } from '../common/fireblocks-client.service';
import { DepositService } from './deposit.service';
import { WithdrawalService } from '../withdrawal/withdrawal.service';

@Module({
  providers: [
    {
      provide: 'DB_POOL',
      useFactory: () =>
        new Pool({
          host:     process.env.DB_HOST     ?? 'localhost',
          port:     parseInt(process.env.DB_PORT ?? '5432', 10),
          database: process.env.DB_NAME     ?? 'casp_fund_ops',
          user:     process.env.DB_USER     ?? 'casp',
          password: process.env.DB_PASSWORD ?? 'casp_secret',
          max: 10,
        }),
    },
    LedgerClientService,
    FireblocksClientService,
    DepositService,
    WithdrawalService,
  ],
  exports: [DepositService, WithdrawalService],
})
export class FundOpsModule {}

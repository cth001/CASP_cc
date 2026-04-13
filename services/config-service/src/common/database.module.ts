import { Module, Global } from '@nestjs/common';
import { Pool } from 'pg';

export const POOL_TOKEN = 'PG_POOL';

export const InjectPool = () => (target: object, key: string | symbol, index: number) => {
  // Simple injection decorator
  Reflect.metadata('design:paramtypes', [])(target, key, index);
};

@Global()
@Module({
  providers: [
    {
      provide: POOL_TOKEN,
      useFactory: () =>
        new Pool({
          connectionString: process.env.DATABASE_URL,
          max: 20,
          idleTimeoutMillis: 30_000,
          connectionTimeoutMillis: 5_000,
        }),
    },
  ],
  exports: [POOL_TOKEN],
})
export class DatabaseModule {}

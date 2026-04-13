import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from '@nestjs/common';
import { AppModule } from './app.module';

async function bootstrap(): Promise<void> {
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({ logger: false }),
    { logger: ['error', 'warn', 'log'] },
  );

  const port = parseInt(process.env.PORT ?? '3015', 10);
  await app.listen(port, '0.0.0.0');
  logger.log(`M15 LP Adapter running on port ${port}`);
  logger.log(`LP Provider: ${process.env.LP_PROVIDER_NAME ?? 'SIMULATED'}`);
}

bootstrap().catch((err) => {
  console.error('Failed to start LP Adapter:', err);
  process.exit(1);
});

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

  const port = parseInt(process.env.PORT ?? '3008', 10);
  await app.listen(port, '0.0.0.0');
  logger.log(`M8 Blockchain Monitor running on port ${port}`);
}

bootstrap().catch((err) => {
  console.error('Failed to start Blockchain Monitor:', err);
  process.exit(1);
});

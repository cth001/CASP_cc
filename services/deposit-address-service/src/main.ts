import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { ValidationPipe, Logger } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { AppModule } from './app.module';

async function bootstrap(): Promise<void> {
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({ logger: false }),
    { logger: ['error', 'warn', 'log'] },
  );

  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));

  const config = new DocumentBuilder()
    .setTitle('M7 Deposit Address Service')
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  SwaggerModule.setup('docs', app, SwaggerModule.createDocument(app, config));

  const port = parseInt(process.env.PORT ?? '3007', 10);
  await app.listen(port, '0.0.0.0');
  logger.log(`M7 Deposit Address Service running on port ${port}`);
  logger.log(`Fireblocks mode: ${process.env.FIREBLOCKS_SIMULATE !== 'false' ? 'SIMULATED' : 'PRODUCTION'}`);
}

bootstrap().catch((err) => {
  console.error('Failed to start Deposit Address Service:', err);
  process.exit(1);
});

import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { ValidationPipe, Logger } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { AppModule } from './app.module';

async function bootstrap() {
  const logger = new Logger('LedgerService');

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({ logger: false }),
  );

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  const docConfig = new DocumentBuilder()
    .setTitle('CASP Ledger Service')
    .setDescription(
      `M10 - Balance & Ledger Service
      ⚠️  CRITICAL: Single source of truth for all asset ownership.
      All endpoints require X-Service-Key (inter-service) or Bearer JWT (user reads).`,
    )
    .setVersion('1.0')
    .addBearerAuth()
    .addApiKey({ type: 'apiKey', in: 'header', name: 'X-Service-Key' }, 'service-key')
    .build();
  const document = SwaggerModule.createDocument(app, docConfig);
  SwaggerModule.setup('docs', app, document);

  const port = process.env.LEDGER_SERVICE_PORT ?? 3010;
  await app.listen(port, '0.0.0.0');
  logger.log(`Ledger Service running on port ${port}`);
}

bootstrap();

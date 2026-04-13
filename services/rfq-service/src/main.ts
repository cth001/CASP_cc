import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { ValidationPipe, Logger } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { AppModule } from './app.module';

async function bootstrap() {
  const logger = new Logger('Bootstrap');

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({ logger: false }),
  );

  // ─── Global Validation Pipe ───────────────────────────────────
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,        // strip unknown properties
      forbidNonWhitelisted: true,
      transform: true,        // auto-transform payloads to DTO types
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  // ─── Swagger / OpenAPI ────────────────────────────────────────
  const config = new DocumentBuilder()
    .setTitle('CASP RFQ Service')
    .setDescription(
      'Request-For-Quote and Quote management service. ' +
      'Handles RFQ lifecycle (PENDING → ASSIGNED → QUOTED) and ' +
      'Quote lifecycle (DRAFT_INTERNAL → ISSUED → VIEWED → CONSUMED/EXPIRED/REPLACED/INVALIDATED).',
    )
    .setVersion('1.0')
    .addBearerAuth()
    .addApiKey({ type: 'apiKey', in: 'header', name: 'x-service-key' }, 'x-service-key')
    .addTag('rfq', 'RFQ (Request for Quote) management')
    .addTag('quotes', 'Quote issuance and lifecycle management')
    .build();

  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api/docs', app, document);

  // ─── Start ────────────────────────────────────────────────────
  const port = parseInt(process.env.PORT ?? '3012', 10);
  const host = process.env.HOST ?? '0.0.0.0';

  await app.listen(port, host);
  logger.log(`RFQ Service running on http://${host}:${port}`);
  logger.log(`Swagger UI: http://${host}:${port}/api/docs`);
}

bootstrap().catch((err) => {
  console.error('Failed to start RFQ Service:', err);
  process.exit(1);
});

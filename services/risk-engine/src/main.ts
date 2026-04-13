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

  // ─── Global Validation ────────────────────────────────────────
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  // ─── Swagger / OpenAPI ────────────────────────────────────────
  const config = new DocumentBuilder()
    .setTitle('CASP Risk Engine')
    .setDescription(
      'M11 Risk Engine: rule evaluation, velocity / amount / daily-limit / asset-restriction / KYB checks. ' +
      'Consumes RFQ_CREATED and WITHDRAWAL_REQUESTED Kafka events; ' +
      'publishes RISK_APPROVED, RFQ_RISK_REJECTED, RISK_MANUAL_REVIEW.',
    )
    .setVersion('1.0')
    .addBearerAuth()
    .addApiKey({ type: 'apiKey', in: 'header', name: 'x-service-key' }, 'x-service-key')
    .addTag('rules', 'Risk rule CRUD and approval workflow')
    .addTag('decisions', 'Risk decision audit log')
    .build();

  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api/docs', app, document);

  // ─── Start ────────────────────────────────────────────────────
  const port = parseInt(process.env.PORT ?? '3011', 10);
  const host = process.env.HOST ?? '0.0.0.0';

  await app.listen(port, host);
  logger.log(`Risk Engine running on http://${host}:${port}`);
  logger.log(`Swagger UI: http://${host}:${port}/api/docs`);
}

bootstrap().catch((err) => {
  console.error('Failed to start Risk Engine:', err);
  process.exit(1);
});

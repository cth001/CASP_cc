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
  );

  // ── Validation ────────────────────────────────────────────────
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  // ── Swagger ────────────────────────────────────────────────────
  const config = new DocumentBuilder()
    .setTitle('CASP Authorization Service (M13)')
    .setDescription(
      'Trade Authorization Service — second-factor PIN/TOTP verification ' +
      'for quote acceptance and high-value operations.',
    )
    .setVersion('0.1.0')
    .addBearerAuth()
    .addApiKey({ type: 'apiKey', name: 'X-Service-Key', in: 'header' }, 'X-Service-Key')
    .build();

  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('docs', app, document);

  // ── Listen ─────────────────────────────────────────────────────
  const port = parseInt(process.env.PORT ?? '3013', 10);
  await app.listen(port, '0.0.0.0');
  logger.log(`Authorization Service listening on port ${port}`);
  logger.log(`Swagger: http://localhost:${port}/docs`);
}

bootstrap().catch((err: unknown) => {
  console.error('Failed to start Authorization Service:', err);
  process.exit(1);
});

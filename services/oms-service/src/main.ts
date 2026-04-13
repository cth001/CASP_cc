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

  app.useGlobalPipes(new ValidationPipe({
    whitelist: true, forbidNonWhitelisted: true,
    transform: true, transformOptions: { enableImplicitConversion: true },
  }));

  const config = new DocumentBuilder()
    .setTitle('CASP OMS (M14)')
    .setDescription('Order Management Service — 11-state trade lifecycle machine')
    .setVersion('0.1.0')
    .addBearerAuth()
    .addApiKey({ type: 'apiKey', name: 'X-Service-Key', in: 'header' }, 'X-Service-Key')
    .build();
  SwaggerModule.setup('docs', app, SwaggerModule.createDocument(app, config));

  const port = parseInt(process.env.PORT ?? '3014', 10);
  await app.listen(port, '0.0.0.0');
  logger.log(`OMS Service listening on port ${port}`);
  logger.log(`Swagger: http://localhost:${port}/docs`);
}

bootstrap().catch((err: unknown) => {
  console.error('Failed to start OMS Service:', err);
  process.exit(1);
});

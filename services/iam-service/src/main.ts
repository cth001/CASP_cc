import { NestFactory, Reflector } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { ValidationPipe, Logger } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { RolesGuard } from './common/guards/roles.guard';
import { PermissionsGuard } from './common/guards/permissions.guard';

async function bootstrap() {
  const logger = new Logger('IamService');

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({ logger: false }),
  );

  // Global validation
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  // Apply roles and permissions guards globally (after JWT guard from APP_GUARD)
  const reflector = app.get(Reflector);
  app.useGlobalGuards(new RolesGuard(reflector), new PermissionsGuard(reflector));

  // Swagger
  const docConfig = new DocumentBuilder()
    .setTitle('CASP IAM Service')
    .setDescription('M5 - Identity & Access Management: Auth, MFA, RBAC, Institution Management, API Keys')
    .setVersion('1.0')
    .addBearerAuth()
    .addApiKey({ type: 'apiKey', in: 'header', name: 'X-Service-Key' }, 'service-key')
    .build();
  const document = SwaggerModule.createDocument(app, docConfig);
  SwaggerModule.setup('docs', app, document);

  const port = process.env.IAM_SERVICE_PORT ?? 3005;
  await app.listen(port, '0.0.0.0');
  logger.log(`IAM Service running on port ${port}`);
}

bootstrap();

import 'dotenv/config';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const port = process.env.PORT != null ? parseInt(process.env.PORT, 10) : 3000;
  const configuredOrigin = process.env.FRONTEND_ORIGIN ?? 'http://localhost:4200';
  const corsOrigins = Array.from(
    new Set([
      configuredOrigin,
      'http://localhost:4200',
      'http://localhost:3000',
    ]),
  );

  app.enableCors({
    origin: corsOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  await app.listen(port);
  console.log(`Backend running at http://localhost:${port}`);
  console.log(`CORS allowed for: ${corsOrigins.join(', ')}`);
}

bootstrap();

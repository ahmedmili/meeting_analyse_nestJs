import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const port = process.env.PORT != null ? parseInt(process.env.PORT, 10) : 3000;
  const origin = process.env.FRONTEND_ORIGIN ?? 'http://localhost:4200';

  app.enableCors({
    origin: [origin, 'http://localhost:4200'],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  });

  await app.listen(port);
  console.log(`Backend running at http://localhost:${port}`);
  console.log(`CORS allowed for: ${origin}`);
}

bootstrap();

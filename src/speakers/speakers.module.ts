import { Module } from '@nestjs/common';
import { SpeakersController } from './speakers.controller';
import { AiModule } from '../ai/ai.module';
import { PrismaModule } from '../prisma/prisma.module';

@Module({
  imports: [AiModule, PrismaModule],
  controllers: [SpeakersController],
})
export class SpeakersModule {}

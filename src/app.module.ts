import { Module } from '@nestjs/common';
import { AiModule } from './ai/ai.module';
import { MeetingModule } from './meeting/meeting.module';
import { SpeakersModule } from './speakers/speakers.module';
import { PrismaModule } from './prisma/prisma.module';

@Module({
  imports: [PrismaModule, AiModule, MeetingModule, SpeakersModule],
})
export class AppModule {}

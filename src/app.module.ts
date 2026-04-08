import { Module } from '@nestjs/common';
import { AiModule } from './ai/ai.module';
import { MeetingModule } from './meeting/meeting.module';
import { ParamsModule } from './params/params.module';
import { UsersModule } from './users/users.module';
import { SpeakersModule } from './speakers/speakers.module';
import { PrismaModule } from './prisma/prisma.module';

@Module({
  imports: [PrismaModule, AiModule, MeetingModule, ParamsModule, UsersModule, SpeakersModule],
})
export class AppModule {}

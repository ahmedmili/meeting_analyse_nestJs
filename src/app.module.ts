import { Module } from '@nestjs/common';
import { AiModule } from './ai/ai.module';
import { MeetingModule } from './meeting/meeting.module';
import { ParamsModule } from './params/params.module';
import { UsersModule } from './users/users.module';

@Module({
  imports: [AiModule, MeetingModule, ParamsModule, UsersModule],
})
export class AppModule {}

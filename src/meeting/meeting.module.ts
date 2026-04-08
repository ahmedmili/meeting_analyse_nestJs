import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { PdfModule } from '../pdf/pdf.module';
import { MeetingController } from './meeting.controller';
import { MeetingsController } from './meetings.controller';
import { MeetingProgressService } from './meeting-progress.service';

@Module({
  imports: [AiModule, PdfModule],  // PrismaModule est @Global() → injecté automatiquement
  controllers: [MeetingController, MeetingsController],
  providers: [MeetingProgressService],
})
export class MeetingModule {}

import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { ClerkAuthGuard } from '../auth/clerk-auth.guard';
import { PdfModule } from '../pdf/pdf.module';
import { MeetingExportController } from './export';
import { MeetingsController } from './list';
import { MeetingController, MeetingIngestService } from './pipeline';
import {
  MeetingProgressController,
  MeetingProgressService,
  MeetingProgressTokenService,
} from './progress';

@Module({
  imports: [AiModule, PdfModule],  // PrismaModule est @Global() → injecté automatiquement
  controllers: [
    MeetingController,
    MeetingExportController,
    MeetingProgressController,
    MeetingsController,
  ],
  providers: [MeetingIngestService, MeetingProgressService, MeetingProgressTokenService, ClerkAuthGuard],
})
export class MeetingModule {}

import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { ClerkAuthGuard } from '../auth/clerk-auth.guard';
import { PdfModule } from '../pdf/pdf.module';
import { MeetingExportController } from './export';
import { MeetingsController } from './list';
import {
  MeetingArtifactService,
  MeetingAiPipelineService,
  MeetingController,
  MeetingIngestQueueService,
  MeetingIngestService,
  MeetingPersistenceService,
  MeetingPipelineLogger,
  MeetingReprocessService,
} from './pipeline';
import {
  MeetingProgressController,
  MeetingProgressService,
  MeetingProgressTokenService,
} from './progress';
import { MeetingAccessService } from './shared';

@Module({
  imports: [AiModule, PdfModule],  // PrismaModule est @Global() → injecté automatiquement
  controllers: [
    MeetingController,
    MeetingExportController,
    MeetingProgressController,
    MeetingsController,
  ],
  providers: [
    MeetingIngestService,
    MeetingArtifactService,
    MeetingAiPipelineService,
    MeetingIngestQueueService,
    MeetingPersistenceService,
    MeetingPipelineLogger,
    MeetingReprocessService,
    MeetingAccessService,
    MeetingProgressService,
    MeetingProgressTokenService,
    ClerkAuthGuard,
  ],
})
export class MeetingModule {}

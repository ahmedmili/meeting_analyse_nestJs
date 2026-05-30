import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { MeetingPipelineLogger } from './meeting-pipeline-logger.service';

@Injectable()
export class MeetingIngestQueueService {
  private readonly maxConcurrentIngest =
    Number.parseInt(process.env.MEETING_INGEST_CONCURRENCY ?? '2', 10) || 2;
  private readonly queueWaitTimeoutMs =
    Number.parseInt(process.env.MEETING_INGEST_QUEUE_TIMEOUT_MS ?? '180000', 10) || 180000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly pipelineLogger: MeetingPipelineLogger,
  ) {}

  async waitForProcessingCapacity(meetingId: string): Promise<void> {
    const startedAt = Date.now();
    while (Date.now() - startedAt < this.queueWaitTimeoutMs) {
      const processing = await this.prisma.meeting.count({
        where: { aiStatus: 'processing' },
      });
      if (processing <= this.maxConcurrentIngest) {
        return;
      }
      this.pipelineLogger.structured('warn', 'processing_capacity_wait', meetingId, {
        processing,
        max: this.maxConcurrentIngest,
      });
      await this.sleep(750);
    }
    throw new Error('Processing queue timeout');
  }

  async acquireIngestSlot(meetingId: string): Promise<void> {
    const startedAt = Date.now();
    while (Date.now() - startedAt < this.queueWaitTimeoutMs) {
      const processing = await this.prisma.meeting.count({
        where: { aiStatus: 'processing' },
      });
      if (processing < this.maxConcurrentIngest) {
        const claim = await this.prisma.meeting.updateMany({
          where: { id: meetingId, aiStatus: 'queued' },
          data: { aiStatus: 'processing', aiCalled: true },
        });
        if (claim.count > 0) {
          return;
        }
      }
      await this.sleep(750);
    }
    throw new Error('Ingest queue timeout');
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
}

import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { AiService } from '../../ai/ai.service';
import { PrismaService } from '../../prisma/prisma.service';
import { MeetingProgressService } from '../progress/meeting-progress.service';
import { MEETING_STORAGE_DIR } from '../shared';
import { MeetingAiPipelineService } from './meeting-ai-pipeline.service';
import { MeetingArtifactService } from './meeting-artifact.service';
import { MeetingIngestQueueService } from './meeting-ingest-queue.service';
import { MeetingIngestService } from './meeting-ingest.service';
import { MeetingPersistenceService } from './meeting-persistence.service';
import { MeetingPipelineLogger } from './meeting-pipeline-logger.service';
import { MeetingReprocessService } from './meeting-reprocess.service';

describe('MeetingIngestService reprocess lifecycle', () => {
  const meeting = {
    id: 'meeting-test',
    file: 'test-reprocess.wav',
    title: 'Test',
    meetingDate: '',
    detectedLanguage: null,
    lang: 'fr',
    participants: '',
  };

  let prisma: {
    meeting: {
      findUnique: jest.Mock;
      update: jest.Mock;
      count: jest.Mock;
    };
  };
  let progress: { emit: jest.Mock };
  let service: MeetingIngestService;

  beforeEach(() => {
    mkdirSync(MEETING_STORAGE_DIR, { recursive: true });
    writeFileSync(join(MEETING_STORAGE_DIR, meeting.file), Buffer.from('wav'));
    prisma = {
      meeting: {
        findUnique: jest.fn().mockResolvedValue(meeting),
        update: jest.fn().mockResolvedValue({}),
        count: jest.fn().mockResolvedValue(1),
      },
    };
    progress = { emit: jest.fn() };
    service = new MeetingIngestService(
      {} as AiService,
      prisma as unknown as PrismaService,
      progress as unknown as MeetingProgressService,
      new MeetingIngestQueueService(
        prisma as unknown as PrismaService,
        new MeetingPipelineLogger(),
      ),
      new MeetingPersistenceService(prisma as unknown as PrismaService),
      new MeetingPipelineLogger(),
      {} as unknown as MeetingArtifactService,
      {} as MeetingAiPipelineService,
      new MeetingReprocessService(),
    );
  });

  afterEach(() => {
    rmSync(join(MEETING_STORAGE_DIR, meeting.file), { force: true });
  });

  it('emits a terminal error when stored audio is missing', async () => {
    rmSync(join(MEETING_STORAGE_DIR, meeting.file), { force: true });
    const runId = service.startReprocessRun(meeting.id);

    await service.reprocessFromStoredAudio(meeting.id, runId);

    expect(prisma.meeting.update).toHaveBeenCalledWith({
      where: { id: meeting.id },
      data: { aiCalled: true, aiStatus: 'error' },
    });
    expect(progress.emit).toHaveBeenCalledWith(
      meeting.id,
      expect.objectContaining({ step: 'error', done: true }),
    );
  });

  it('prevents an older forced reprocess run from overwriting a newer run', async () => {
    let call = 0;
    let releaseOldRun!: () => void;
    const oldRunStarted = new Promise<void>((resolve) => {
      releaseOldRun = resolve;
    });
    let markOldRunStarted!: () => void;
    const oldRunReachedPipeline = new Promise<void>((resolve) => {
      markOldRunStarted = resolve;
    });

    jest.spyOn(service, 'applyWhisperxPipeline').mockImplementation(
      async (
        _meetingId,
        _wavBuffer,
        _filename,
        _language,
        _meetingDate,
        _expectedSpeakers,
        body,
      ) => {
        call += 1;
        if (call === 1) {
          markOldRunStarted();
          await oldRunStarted;
          body.transcript = 'old transcript';
        } else {
          body.transcript = 'new transcript';
        }
        return { storedAudioArtifacts: undefined };
      },
    );

    const oldRun = service.startReprocessRun(meeting.id);
    const oldPromise = service.reprocessFromStoredAudio(meeting.id, oldRun);
    await oldRunReachedPipeline;
    const newRun = service.startReprocessRun(meeting.id);
    await service.reprocessFromStoredAudio(meeting.id, newRun);
    releaseOldRun();
    await oldPromise;

    const successfulUpdates = prisma.meeting.update.mock.calls.filter(
      ([arg]) => arg?.data?.aiStatus === 'reprocess_ok',
    );
    expect(successfulUpdates).toHaveLength(1);
    expect(successfulUpdates[0][0].data.transcript).toBe('new transcript');
  });
});

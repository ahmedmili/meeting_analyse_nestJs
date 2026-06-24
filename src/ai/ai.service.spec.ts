import { AiService } from './ai.service';

describe('AiService timeout behavior', () => {
  const originalRealtimeFactor = process.env.AI_TIMEOUT_WHISPERX_REALTIME_FACTOR;
  const originalOverhead = process.env.AI_TIMEOUT_WHISPERX_OVERHEAD_MS;
  const originalMax = process.env.AI_TIMEOUT_WHISPERX_MAX_MS;

  afterEach(() => {
    if (originalRealtimeFactor === undefined) {
      delete process.env.AI_TIMEOUT_WHISPERX_REALTIME_FACTOR;
    } else {
      process.env.AI_TIMEOUT_WHISPERX_REALTIME_FACTOR = originalRealtimeFactor;
    }
    if (originalOverhead === undefined) {
      delete process.env.AI_TIMEOUT_WHISPERX_OVERHEAD_MS;
    } else {
      process.env.AI_TIMEOUT_WHISPERX_OVERHEAD_MS = originalOverhead;
    }
    if (originalMax === undefined) {
      delete process.env.AI_TIMEOUT_WHISPERX_MAX_MS;
    } else {
      process.env.AI_TIMEOUT_WHISPERX_MAX_MS = originalMax;
    }
  });

  it('does not retry a timed out stage', async () => {
    const service = new AiService() as any;
    const timeout = new Error('timeout:summarize:120000ms');
    service._fetchWithStageTimeout = jest.fn().mockRejectedValue(timeout);

    await expect(
      service._requestJson('http://127.0.0.1:8000/summarize', { method: 'POST' }, 'summarize', 2),
    ).rejects.toThrow('timeout:summarize');

    expect(service._fetchWithStageTimeout).toHaveBeenCalledTimes(1);
  });

  it('scales WhisperX timeout from WAV duration for long local meetings', () => {
    process.env.AI_TIMEOUT_WHISPERX_REALTIME_FACTOR = '2';
    process.env.AI_TIMEOUT_WHISPERX_OVERHEAD_MS = '1000';
    process.env.AI_TIMEOUT_WHISPERX_MAX_MS = '10000000';
    const service = new AiService() as any;
    const durationSeconds = 1_800;
    const sampleRate = 16_000;
    const channels = 1;
    const bitsPerSample = 16;
    const byteRate = sampleRate * channels * (bitsPerSample / 8);
    const dataSize = durationSeconds * byteRate;
    const wav = Buffer.alloc(44);
    wav.write('RIFF', 0, 'ascii');
    wav.writeUInt32LE(36 + dataSize, 4);
    wav.write('WAVE', 8, 'ascii');
    wav.write('fmt ', 12, 'ascii');
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(channels, 22);
    wav.writeUInt32LE(sampleRate, 24);
    wav.writeUInt32LE(byteRate, 28);
    wav.writeUInt16LE(channels * (bitsPerSample / 8), 32);
    wav.writeUInt16LE(bitsPerSample, 34);
    wav.write('data', 36, 'ascii');
    wav.writeUInt32LE(dataSize, 40);

    expect(service._estimateWavDurationSeconds(wav)).toBe(durationSeconds);
    expect(service._resolveWhisperxTimeoutMs(wav)).toBe(3_601_000);
  });

  it('returns meeting chat retrieval metadata without changing the contract', async () => {
    const service = new AiService() as any;
    Object.defineProperty(service, 'baseUrl', { get: () => 'http://127.0.0.1:8000' });
    service._requestJson = jest.fn().mockResolvedValue({
      ok: true,
      reply: 'La réunion est fixée au 15 mai.',
      model_used: 'hf:google/flan-t5-base',
      sources: [{ id: 'chunk-1', score: 0.81, preview: 'prochaine réunion fixée au 15 mai' }],
      retrieval_used: true,
    });

    const out = await service.runMeetingChat({
      message: 'Quelle est la date ?',
      meeting_context: 'Résumé',
      transcript_excerpt: 'La prochaine réunion est fixée au 15 mai.',
      lang: 'fr',
    });

    expect(out?.reply).toContain('15 mai');
    expect(out?.model_used).toBe('hf:google/flan-t5-base');
    expect(out?.retrieval_used).toBe(true);
    expect(out?.sources?.[0]?.id).toBe('chunk-1');
  });

  it('submits a meeting pipeline job to the Python jobs API', async () => {
    const service = new AiService() as any;
    Object.defineProperty(service, 'baseUrl', { get: () => 'http://127.0.0.1:8000' });
    service._requestJson = jest.fn().mockResolvedValue({
      ok: true,
      job_id: 'celery-job-1',
      state: 'PENDING',
    });

    const out = await service.submitMeetingPipelineJob({
      meeting_id: 'meeting-1',
      audio_path: 'C:\\storage\\meeting-1.wav',
      filename: 'meeting-1.wav',
      language: 'fr',
      expected_speakers: 3,
      storage_dir: 'C:\\storage',
      run_artifacts: true,
    });

    expect(out?.job_id).toBe('celery-job-1');
    expect(service._requestJson).toHaveBeenCalledWith(
      'http://127.0.0.1:8000/api/jobs/meeting-pipeline',
      expect.objectContaining({ method: 'POST' }),
      'whisperx_pipeline',
      0,
      15000,
    );
  });

  it('polls a meeting pipeline job status from the Python jobs API (lite)', async () => {
    const service = new AiService() as any;
    Object.defineProperty(service, 'baseUrl', { get: () => 'http://127.0.0.1:8000' });
    service._requestJson = jest.fn().mockResolvedValue({
      ok: true,
      job_id: 'celery-job-1',
      state: 'PROGRESS',
      step: 'whisperx',
      message: 'Transcription WhisperX en cours.',
    });

    const out = await service.getMeetingPipelineJobStatus('celery-job-1');

    expect(out?.state).toBe('PROGRESS');
    expect(out?.step).toBe('whisperx');
    expect(service._requestJson).toHaveBeenCalledWith(
      'http://127.0.0.1:8000/api/jobs/celery-job-1?lite=1',
      { method: 'GET' },
      'job_status',
      2,
      60000,
    );
  });
});

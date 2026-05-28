import { AiService } from './ai.service';

describe('AiService timeout behavior', () => {
  it('does not retry a timed out stage', async () => {
    const service = new AiService() as any;
    const timeout = new Error('timeout:summarize:120000ms');
    service._fetchWithStageTimeout = jest.fn().mockRejectedValue(timeout);

    await expect(
      service._requestJson('http://127.0.0.1:8000/summarize', { method: 'POST' }, 'summarize', 2),
    ).rejects.toThrow('timeout:summarize');

    expect(service._fetchWithStageTimeout).toHaveBeenCalledTimes(1);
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
});

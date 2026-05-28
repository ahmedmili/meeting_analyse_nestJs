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
});

import {
  buildMeetingChatContextBlock,
  buildTranscriptExcerptForChat,
  capMeetingChatHistory,
  isStubOrFallbackSummary,
  resolveIngestSummaryBody,
} from './meeting-pipeline-helpers.util';

describe('meeting-pipeline-helpers', () => {
  describe('resolveIngestSummaryBody', () => {
    it('maps Python summarize response to summary body', () => {
      const body = resolveIngestSummaryBody('transcript long', {
        ok: true,
        model_used: 'ollama:llama3.2',
        context: 'Réunion sur le budget.',
        key_points: ['Décision Q2', 'Suivi finance'],
      });
      expect(body.modelUsed).toBe('ollama:llama3.2');
      expect(body.context).toBe('Réunion sur le budget.');
      expect(body.key_points).toEqual(['Décision Q2', 'Suivi finance']);
    });

    it('falls back to transcript excerpt when summarize fails', () => {
      const transcript = 'a'.repeat(2500);
      const body = resolveIngestSummaryBody(transcript, {
        ok: false,
        error: 'timeout',
      });
      expect(body.modelUsed).toBe('tfidf_fallback');
      expect(body.context.length).toBeLessThanOrEqual(2001);
      expect(body.key_points[0]).toContain('Synthèse IA indisponible');
      expect(body.key_points[0]).toContain('timeout');
    });
  });

  describe('isStubOrFallbackSummary', () => {
    it('detects disabled_temporarily stub', () => {
      expect(
        isStubOrFallbackSummary({
          model: 'disabled_temporarily',
          key_points: ['Synthèse IA temporairement désactivée'],
        }),
      ).toBe(true);
    });

    it('returns false for real Ollama summary', () => {
      expect(
        isStubOrFallbackSummary({
          model: 'ollama:llama3.2',
          key_points: ['Point A'],
        }),
      ).toBe(false);
    });
  });

  describe('buildMeetingChatContextBlock', () => {
    it('includes structured key_points and detected language', () => {
      const block = buildMeetingChatContextBlock({
        title: 'Stand-up',
        meetingDate: '2026-05-19',
        participants: 'Alice',
        aiStatus: 'ok',
        detectedLanguage: 'fr',
        summary: { context: 'Résumé court', key_points: ['KP résumé'] },
        structured: {
          key_points: ['KP structuré'],
          actions: ['Envoyer CR'],
          decisions: ['Go live'],
        },
      });
      expect(block).toContain('Langue détectée: fr');
      expect(block).toContain('Points clés (structuré): KP structuré');
      expect(block).toContain('Actions: Envoyer CR');
      expect(block).toContain('Décisions: Go live');
    });
  });

  describe('buildTranscriptExcerptForChat', () => {
    it('returns head and tail for long transcripts', () => {
      const t = 'H'.repeat(5000) + 'M'.repeat(5000) + 'T'.repeat(5000);
      const excerpt = buildTranscriptExcerptForChat(t, { headChars: 100, tailChars: 100 });
      expect(excerpt.startsWith('H'.repeat(100))).toBe(true);
      expect(excerpt.endsWith('T'.repeat(100))).toBe(true);
      expect(excerpt).toContain('section centrale omise');
    });
  });

  describe('capMeetingChatHistory', () => {
    it('keeps at most 6 turns and caps total chars', () => {
      const history = Array.from({ length: 10 }, (_, i) => ({
        role: 'user' as const,
        content: `msg-${i}-${'x'.repeat(500)}`,
      }));
      const capped = capMeetingChatHistory(history);
      expect(capped.length).toBeLessThanOrEqual(6);
      const total = capped.reduce((n, h) => n + h.content.length, 0);
      expect(total).toBeLessThanOrEqual(4000);
    });
  });
});

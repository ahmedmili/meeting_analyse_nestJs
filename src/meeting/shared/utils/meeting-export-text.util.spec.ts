import { buildMeetingExportText } from './meeting-export-text.util';
import { normalizeMeetingForExport } from './meeting-export-data.util';

describe('meeting export', () => {
  const sampleMeeting = {
    id: 'm1',
    title: 'Revue produit Q2',
    meetingDate: '2026-06-05',
    participants: 'Alice, Bob',
    lang: 'fr',
    detectedLanguage: 'fr',
    summaryModel: 'mistral',
    summary: {
      context: 'Discussion sur la roadmap.',
      key_points: ['Lancement en juillet', 'Budget validé'],
      model: 'mistral',
    },
    structured: {
      actions: ['Préparer la démo'],
      decisions: ['Go pour le lancement'],
      key_points: ['Priorité mobile'],
    },
    diarizedTranscript: [
      { start: 0, end: 12, speaker: 'Alice', text: 'Bonjour à tous.' },
      { start: 12, end: 45, speaker: 'Bob', text: 'On valide le lancement.' },
    ],
    transcript: 'Bonjour à tous. On valide le lancement.',
  };

  it('normalizes camelCase diarized transcript and duration', () => {
    const data = normalizeMeetingForExport(sampleMeeting);
    expect(data.diarizedTranscript).toHaveLength(2);
    expect(data.durationLabel).toBe('00:45');
    expect(data.detectedLanguage).toBe('FR');
  });

  it('formats millisecond timestamps stored as meeting_date', () => {
    const data = normalizeMeetingForExport({
      ...sampleMeeting,
      meetingDate: '1780138440000',
    });
    expect(data.dateFormatted).not.toBe('1780138440000');
    expect(data.dateFormatted).toMatch(/2026/);
    expect(data.dateFormatted).toMatch(/:/);
  });

  it('builds structured markdown with table, toc and diarized turns', () => {
    const { md } = buildMeetingExportText(sampleMeeting);

    expect(md).toContain('# Compte rendu — Revue produit Q2');
    expect(md).toContain('| **Durée estimée** | 00:45 |');
    expect(md).toContain('## Sommaire');
    expect(md).toContain('## Synthèse structurée');
    expect(md).toContain('### Actions à mener');
    expect(md).toContain('**Alice** · `00:00`');
    expect(md).toContain('> Bonjour à tous.');
  });

  it('builds plain text with sections and timestamps', () => {
    const { txt } = buildMeetingExportText(sampleMeeting);

    expect(txt).toContain('COMPTE RENDU DE RÉUNION');
    expect(txt).toContain('SOMMAIRE');
    expect(txt).toContain('[00:00] Alice');
    expect(txt).toContain('ACTIONS À MENER');
  });
});

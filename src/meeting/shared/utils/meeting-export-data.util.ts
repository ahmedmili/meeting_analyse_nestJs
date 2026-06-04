export interface DiarizedTurn {
  start: number;
  end: number;
  speaker: string;
  text: string;
}

export interface MeetingExportSummary {
  title: string;
  date: string;
  participants: string;
  model: string;
  context: string;
  key_points: string[];
}

export interface MeetingExportStructured {
  key_points: string[];
  actions: string[];
  decisions: string[];
}

export interface NormalizedMeetingExport {
  id: string;
  title: string;
  dateRaw: string;
  dateFormatted: string;
  participants: string;
  lang: string;
  detectedLanguage: string;
  model: string;
  generatedAt: string;
  durationLabel: string;
  summary: MeetingExportSummary | null;
  structured: MeetingExportStructured | null;
  diarizedTranscript: DiarizedTurn[];
  plainTranscript: string;
}

function safeJsonParse(value: unknown): Record<string, unknown> | null {
  if (value == null) return null;
  if (typeof value === 'object') return value as Record<string, unknown>;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function asStringArray(value: unknown, maxItems = 120, maxLen = 800): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((x) => String(x ?? '').trim())
    .filter(Boolean)
    .slice(0, maxItems)
    .map((s) => (s.length <= maxLen ? s : `${s.slice(0, maxLen)}…`));
}

function safeText(value: unknown, maxLen: number): string {
  const str = typeof value === 'string' ? value : String(value ?? '');
  if (str.length <= maxLen) return str;
  return `${str.slice(0, maxLen)}…`;
}

function pickString(meeting: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const v = meeting[key];
    if (v != null && String(v).trim()) return String(v).trim();
  }
  return '';
}

export function formatExportTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function parseMeetingDateValue(raw: string): Date | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return null;
    const ms = n < 1e12 ? n * 1000 : n;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) return new Date(parsed);
  return null;
}

export function formatMeetingDate(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '—';

  const d = parseMeetingDateValue(trimmed);
  if (!d) return trimmed;

  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
  if (dateOnly) {
    return d.toLocaleDateString('fr-FR', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    });
  }

  return d.toLocaleString('fr-FR', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatGeneratedAt(date = new Date()): string {
  return date.toLocaleString('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function parseDiarizedTranscript(raw: unknown): DiarizedTurn[] {
  const arr = Array.isArray(raw) ? raw : null;
  if (!arr?.length) return [];

  return arr
    .map((t: Record<string, unknown>) => ({
      start: typeof t?.start === 'number' ? t.start : 0,
      end: typeof t?.end === 'number' ? t.end : 0,
      speaker: safeText(t?.speaker, 80),
      text: safeText(t?.text, 4000).trim(),
    }))
    .filter((t) => t.text.length > 0)
    .slice(0, 2000);
}

function estimateDurationLabel(turns: DiarizedTurn[]): string {
  if (!turns.length) return '—';
  const maxEnd = Math.max(...turns.map((t) => t.end ?? 0));
  if (maxEnd <= 0) return '—';
  return formatExportTime(maxEnd);
}

function normalizeSummary(
  meeting: Record<string, unknown>,
  title: string,
  dateRaw: string,
  participants: string,
  model: string,
): MeetingExportSummary | null {
  const raw = meeting.summary;
  if (!raw) return null;
  const s = safeJsonParse(raw) ?? (typeof raw === 'object' ? (raw as Record<string, unknown>) : null);
  if (!s) return null;

  const context = safeText(s.context, 8000);
  const keyPoints = asStringArray(s.key_points);
  if (!context && keyPoints.length === 0) return null;

  return {
    title: safeText(s.title, 300) || title,
    date: safeText(s.date, 120) || dateRaw,
    participants: safeText(s.participants, 400) || participants,
    model: safeText(s.model, 120) || model,
    context,
    key_points: keyPoints,
  };
}

function normalizeStructured(raw: unknown): MeetingExportStructured | null {
  const s = safeJsonParse(raw) ?? (typeof raw === 'object' && raw ? (raw as Record<string, unknown>) : null);
  if (!s) return null;

  const structured: MeetingExportStructured = {
    key_points: asStringArray(s.key_points),
    actions: asStringArray(s.actions),
    decisions: asStringArray(s.decisions),
  };

  if (
    structured.key_points.length === 0 &&
    structured.actions.length === 0 &&
    structured.decisions.length === 0
  ) {
    return null;
  }
  return structured;
}

export function normalizeMeetingForExport(meeting: Record<string, unknown>): NormalizedMeetingExport {
  const title = pickString(meeting, 'title') || 'Réunion';
  const dateRaw = pickString(meeting, 'meetingDate', 'meeting_date');
  const participants = pickString(meeting, 'participants');
  const model =
    pickString(meeting, 'summaryModel', 'summary_model') ||
    safeText(safeJsonParse(meeting.summary)?.model, 120) ||
    'IA';

  const lang = (pickString(meeting, 'lang') || 'fr').toUpperCase();
  const detectedLanguage = (
    pickString(meeting, 'detectedLanguage', 'detected_language') || lang
  ).toUpperCase();

  const diarizedRaw = meeting.diarizedTranscript ?? meeting.diarized_transcript;
  const diarizedTranscript = parseDiarizedTranscript(diarizedRaw);
  const plainTranscript = safeText(meeting.transcript, 200000);

  return {
    id: pickString(meeting, 'id'),
    title,
    dateRaw,
    dateFormatted: formatMeetingDate(dateRaw),
    participants: participants || '—',
    lang,
    detectedLanguage,
    model,
    generatedAt: formatGeneratedAt(),
    durationLabel: estimateDurationLabel(diarizedTranscript),
    summary: normalizeSummary(meeting, title, dateRaw, participants, model),
    structured: normalizeStructured(meeting.structured),
    diarizedTranscript,
    plainTranscript,
  };
}

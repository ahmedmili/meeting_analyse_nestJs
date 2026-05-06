/**
 * Fusion transcript ASR (Whisper) + diarisation : un locuteur par morceau de texte.
 *
 * Problèmes évités ici (anciennes versions) :
 * - Segment Whisper long qui couvre deux locuteurs → un seul recouvrement « gagnant » (souvent SPEAKER_0).
 * - Filtrage des segments diar < 1s → alternances courtes supprimées → timeline à un locuteur.
 * - Découpe « phrases » + répartition au prorata des caractères → décalage par rapport au signal.
 *
 * Stratégie : pour chaque segment [start, end], on place des **coupures aux frontières**
 * des segments diarisation qui intersectent cet intervalle, puis on assigne chaque sous-fenêtre
 * au locuteur avec le plus grand recouvrement (fenêtres diar légèrement paddées pour le score).
 */

export type DiarizationSegmentInput = { start_s: number; end_s: number; speaker: string };
export type TranscriptSegmentInput = { start: number; end: number; text: string };

export type MergedDiarizedSegment = {
  start: number;
  end: number;
  text: string;
  speaker: string;
  is_overlap: boolean;
  speaker_conflict: boolean;
  speaker_confidence: number;
  identity_confidence?: number | null;
  identity_mode?: 'auto_assign' | 'suggest' | 'needs_review';
  source_model?: string;
  speaker_assignment: 'overlap' | 'midpoint' | 'nearest' | 'unknown' | 'default';
};

const UNKNOWN_SPEAKER = 'UNKNOWN';
/** Padding (s) appliqué uniquement au calcul des recouvrements, pas aux coupures temporelles. */
const OVERLAP_PADDING_S = 0.12;
/** Recouvrement minimal (meilleur locuteur / durée sous-fenêtre) pour accepter une étiquette. */
const MIN_OVERLAP_RATIO = 0.42;
const MIN_OVERLAP_RATIO_SHORT = 0.22;
const SHORT_WINDOW_S = 0.38;
/** Sous-fenêtres plus courtes que ça (sauf dernière) sont fusionnées au voisin pour éviter du texte vide bruité. */
const MIN_SUBWINDOW_S = 0.06;
/** Ambiguïté : second / premier recouvrement au-dessus de ce ratio → conflit signalé. */
const AMBIGUOUS_SECOND_OVER_FIRST = 0.78;

export function sanitizeAsrText(text: string): string {
  return String(text ?? '')
    .replace(/<\|.*?\|>/g, ' ')
    .replace(/[^\p{L}\p{N}\p{P}\p{Zs}\n]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

function parseDiarization(segments: DiarizationSegmentInput[]): DiarizationSegmentInput[] {
  const out: DiarizationSegmentInput[] = [];
  for (const d of Array.isArray(segments) ? segments : []) {
    const start_s = Number(d?.start_s);
    const end_s = Number(d?.end_s);
    const speaker = String(d?.speaker ?? '').trim();
    if (!speaker || !Number.isFinite(start_s) || !Number.isFinite(end_s) || end_s <= start_s + 1e-4) {
      continue;
    }
    out.push({ start_s, end_s, speaker });
  }
  out.sort((a, b) => a.start_s - b.start_s || a.end_s - b.end_s);
  return out;
}

function withOverlapPadding(segments: DiarizationSegmentInput[]): DiarizationSegmentInput[] {
  return segments.map((d) => ({
    start_s: Math.max(0, d.start_s - OVERLAP_PADDING_S),
    end_s: d.end_s + OVERLAP_PADDING_S,
    speaker: d.speaker,
  }));
}

/**
 * Points triés dans [t0, t1] : extrémités + bords des segments diar qui recoupent (diar brute).
 */
function collectCutPoints(t0: number, t1: number, diar: DiarizationSegmentInput[]): number[] {
  const lo = Math.min(t0, t1);
  const hi = Math.max(t0, t1);
  const pts = new Set<number>([lo, hi]);
  for (const d of diar) {
    const a = Math.max(lo, d.start_s);
    const b = Math.min(hi, d.end_s);
    if (b > a + 1e-4) {
      pts.add(a);
      pts.add(b);
    }
  }
  const sorted = [...pts].sort((x, y) => x - y);
  const merged: number[] = [];
  const eps = 0.04;
  for (const p of sorted) {
    if (!merged.length || p - merged[merged.length - 1] >= eps - 1e-6) {
      merged.push(p);
    } else {
      merged[merged.length - 1] = p;
    }
  }
  return merged;
}

function mergeTinySubwindows(
  windows: Array<{ start: number; end: number }>,
): Array<{ start: number; end: number }> {
  if (windows.length <= 1) return windows;
  const out: Array<{ start: number; end: number }> = [];
  for (const w of windows) {
    const dur = w.end - w.start;
    if (dur < MIN_SUBWINDOW_S && out.length > 0) {
      out[out.length - 1].end = w.end;
    } else {
      out.push({ ...w });
    }
  }
  return out;
}

/** Répartit le texte au prorata des durées (aligné au signal, pas au nombre de caractères). */
function allocateTextByDuration(
  fullText: string,
  durations: number[],
): string[] {
  const total = durations.reduce((s, d) => s + Math.max(0, d), 0);
  const n = durations.length;
  if (total <= 0 || n === 0) return durations.map(() => '');
  const out: string[] = new Array(n).fill('');
  if (!fullText.length) return out;

  let offset = 0;
  for (let i = 0; i < n; i++) {
    const isLast = i === n - 1;
    const share = Math.max(0, durations[i]) / total;
    const take = isLast ? fullText.length - offset : Math.round(fullText.length * share);
    const end = Math.min(fullText.length, offset + Math.max(0, take));
    out[i] = fullText.slice(offset, end);
    offset = end;
  }
  if (offset < fullText.length && n > 0) {
    out[n - 1] += fullText.slice(offset);
  }
  return out.map((s) => s.replace(/\s+/g, ' ').trim());
}

function pickSpeakerForWindow(
  start: number,
  end: number,
  paddedDiar: DiarizationSegmentInput[],
): Pick<MergedDiarizedSegment, 'speaker' | 'speaker_conflict' | 'speaker_confidence' | 'speaker_assignment'> {
  const dur = Math.max(1e-3, end - start);
  const overlapBySpeaker = new Map<string, number>();
  for (const d of paddedDiar) {
    const ov = Math.max(0, Math.min(end, d.end_s) - Math.max(start, d.start_s));
    if (ov > 0) {
      overlapBySpeaker.set(d.speaker, (overlapBySpeaker.get(d.speaker) ?? 0) + ov);
    }
  }

  if (overlapBySpeaker.size === 0) {
    const mid = (start + end) / 2;
    for (const d of paddedDiar) {
      if (mid >= d.start_s && mid <= d.end_s) {
        return {
          speaker: d.speaker,
          speaker_conflict: true,
          speaker_confidence: 0.35,
          speaker_assignment: 'midpoint',
        };
      }
    }
    let nearest = paddedDiar[0]?.speaker ?? UNKNOWN_SPEAKER;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const d of paddedDiar) {
      const dMid = (d.start_s + d.end_s) / 2;
      const dist = Math.abs(mid - dMid);
      if (dist < bestDist) {
        bestDist = dist;
        nearest = d.speaker;
      }
    }
    if (bestDist > 1.2 || !paddedDiar.length) {
      return {
        speaker: UNKNOWN_SPEAKER,
        speaker_conflict: true,
        speaker_confidence: 0.1,
        speaker_assignment: 'unknown',
      };
    }
    return {
      speaker: nearest,
      speaker_conflict: true,
      speaker_confidence: 0.2,
      speaker_assignment: 'nearest',
    };
  }

  const sorted = [...overlapBySpeaker.entries()]
    .map(([speaker, value]) => ({ speaker, value }))
    .sort((a, b) => b.value - a.value);
  const first = sorted[0]?.value ?? 0;
  const second = sorted[1]?.value ?? 0;
  const confidence = clamp(first / dur, 0, 1);
  const minRatio = dur < SHORT_WINDOW_S ? MIN_OVERLAP_RATIO_SHORT : MIN_OVERLAP_RATIO;
  const ambiguous = first > 0 && second / first >= AMBIGUOUS_SECOND_OVER_FIRST;

  if (confidence < minRatio) {
    return {
      speaker: UNKNOWN_SPEAKER,
      speaker_conflict: true,
      speaker_confidence: Number(confidence.toFixed(3)),
      speaker_assignment: 'unknown',
    };
  }

  return {
    speaker: sorted[0]?.speaker ?? UNKNOWN_SPEAKER,
    speaker_conflict: ambiguous || confidence < 0.52,
    speaker_confidence: Number(confidence.toFixed(3)),
    speaker_assignment: 'overlap',
  };
}

function mergeAdjacentSameSpeaker(rows: MergedDiarizedSegment[]): MergedDiarizedSegment[] {
  const res: MergedDiarizedSegment[] = [];
  for (const row of rows) {
    const last = res[res.length - 1];
    const gap = last ? row.start - last.end : 0;
    if (
      last &&
      row.speaker === last.speaker &&
      gap <= 0.25 &&
      (row.text.length > 0 || last.text.length > 0)
    ) {
      last.end = row.end;
      last.text = [last.text, row.text].filter((t) => t.length > 0).join(' ').trim();
      last.speaker_conflict = last.speaker_conflict || row.speaker_conflict;
      last.speaker_confidence = Math.min(last.speaker_confidence, row.speaker_confidence);
      continue;
    }
    if (!row.text.trim() && row.end - row.start < 0.12) {
      continue;
    }
    res.push({ ...row });
  }
  return res;
}

function splitSegmentByDiarizationBounds(
  seg: TranscriptSegmentInput,
  rawDiar: DiarizationSegmentInput[],
): Array<{ start: number; end: number; text: string }> {
  const t0 = Number(seg.start);
  const t1 = Number(seg.end);
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0 + 1e-4) {
    return [{ start: t0, end: t1, text: sanitizeAsrText(seg.text ?? '') }];
  }

  const cuts = collectCutPoints(t0, t1, rawDiar);
  const windows: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const a = cuts[i];
    const b = cuts[i + 1];
    if (b > a + 1e-4) {
      windows.push({ start: a, end: b });
    }
  }
  if (!windows.length) {
    windows.push({ start: t0, end: t1 });
  }

  const mergedW = mergeTinySubwindows(windows);
  const fullText = sanitizeAsrText(seg.text ?? '');
  const durs = mergedW.map((w) => w.end - w.start);
  const texts = allocateTextByDuration(fullText, durs);

  return mergedW.map((w, i) => ({
    start: Number(w.start.toFixed(3)),
    end: Number(w.end.toFixed(3)),
    text: texts[i] ?? '',
  }));
}

export function mergeDiarizedTranscript(
  transcriptSegments: TranscriptSegmentInput[],
  diarizationSegments: DiarizationSegmentInput[],
): MergedDiarizedSegment[] {
  const rawDiar = parseDiarization(diarizationSegments);
  const paddedDiar = withOverlapPadding(rawDiar);

  if (!rawDiar.length) {
    return (Array.isArray(transcriptSegments) ? transcriptSegments : []).map((seg) => ({
      start: seg.start,
      end: seg.end,
      text: sanitizeAsrText(seg.text ?? ''),
      speaker: UNKNOWN_SPEAKER,
      is_overlap: false,
      speaker_conflict: true,
      speaker_confidence: 0,
      speaker_assignment: 'default' as const,
    }));
  }

  const out: MergedDiarizedSegment[] = [];
  for (const seg of Array.isArray(transcriptSegments) ? transcriptSegments : []) {
    const pieces = splitSegmentByDiarizationBounds(seg, rawDiar);
    for (const p of pieces) {
      if (p.end <= p.start + 1e-4 && !(p.text ?? '').trim()) {
        continue;
      }
      const assign = pickSpeakerForWindow(p.start, p.end, paddedDiar);
      out.push({
        start: p.start,
        end: p.end,
        text: (p.text ?? '').trim(),
        is_overlap: assign.speaker_conflict && assign.speaker_assignment === 'overlap',
        ...assign,
      });
    }
  }

  return mergeAdjacentSameSpeaker(out);
}

/**
 * Assigne un locuteur à chaque segment Whisper.
 * 1) Recouvrement temporel maximal avec la diarisation.
 * 2) Si recouvrement nul (échelle / micro-coupures) : locuteur dont l’intervalle contient le milieu du segment,
 *    sinon celui dont le centre temporel est le plus proche — évite d’attribuer par défaut SPEAKER_0 à tout.
 */
export function mergeDiarizedTranscript(
  transcriptSegments: { start: number; end: number; text: string }[],
  diarizationSegments: { start_s: number; end_s: number; speaker: string }[],
): {
  start: number;
  end: number;
  text: string;
  speaker: string;
  speaker_conflict: boolean;
  speaker_confidence: number;
  speaker_assignment: 'default' | 'overlap' | 'midpoint' | 'nearest';
}[] {
  function splitTextIntoClauses(text: string): string[] {
    const t = (text ?? '').trim();
    if (!t) return [];
    const parts = t.match(/[^.!?…]+[.!?…]?/g);
    if (!parts) return [t];
    return parts.map((p) => p.trim()).filter((p) => p.length > 0);
  }

  function assignSpeakerForWindow(
    start: number,
    end: number,
  ): {
    speaker: string;
    speaker_conflict: boolean;
    speaker_confidence: number;
    speaker_assignment: 'default' | 'overlap' | 'midpoint' | 'nearest';
  } {
    const windowDuration = Math.max(0.001, end - start);
    const overlapBySpeaker = new Map<string, number>();
    for (const d of diarizationSegments) {
      const overlap = Math.max(0, Math.min(end, d.end_s) - Math.max(start, d.start_s));
      if (overlap > 0) {
        overlapBySpeaker.set(d.speaker, (overlapBySpeaker.get(d.speaker) ?? 0) + overlap);
      }
    }

    if (overlapBySpeaker.size > 0) {
      const sorted = [...overlapBySpeaker.entries()]
        .map(([speaker, value]) => ({ speaker, value }))
        .sort((a, b) => b.value - a.value);
      const first = sorted[0]?.value ?? 0;
      const second = sorted[1]?.value ?? 0;
      const confidence = Math.max(0, Math.min(1, first / windowDuration));
      const ambiguousByRatio = first > 0 ? second / first >= 0.75 : false;
      const lowConfidence = confidence < 0.55;
      return {
        speaker: sorted[0]?.speaker ?? diarizationSegments[0].speaker,
        speaker_conflict: ambiguousByRatio || lowConfidence,
        speaker_confidence: Number(confidence.toFixed(3)),
        speaker_assignment: 'overlap',
      };
    }

    const mid = (start + end) / 2;
    for (const d of diarizationSegments) {
      if (mid >= d.start_s && mid <= d.end_s) {
        return {
          speaker: d.speaker,
          speaker_conflict: true,
          speaker_confidence: 0.35,
          speaker_assignment: 'midpoint',
        };
      }
    }

    let nearest = diarizationSegments[0].speaker;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const d of diarizationSegments) {
      const dMid = (d.start_s + d.end_s) / 2;
      const dist = Math.abs(mid - dMid);
      if (dist < bestDist) {
        bestDist = dist;
        nearest = d.speaker;
      }
    }
    return {
      speaker: nearest,
      speaker_conflict: true,
      speaker_confidence: 0.2,
      speaker_assignment: 'nearest',
    };
  }

  if (!diarizationSegments.length) {
    return transcriptSegments.map((seg) => ({
      ...seg,
      speaker: 'SPEAKER_0',
      speaker_conflict: true,
      speaker_confidence: 0,
      speaker_assignment: 'default',
    }));
  }

  return transcriptSegments.flatMap((seg) => {
    const segDuration = Math.max(0.001, seg.end - seg.start);
    const overlapBySpeaker = new Map<string, number>();
    for (const d of diarizationSegments) {
      const overlap = Math.max(0, Math.min(seg.end, d.end_s) - Math.max(seg.start, d.start_s));
      if (overlap > 0) {
        overlapBySpeaker.set(d.speaker, (overlapBySpeaker.get(d.speaker) ?? 0) + overlap);
      }
    }

    const sortedOverlaps = [...overlapBySpeaker.entries()]
      .map(([speaker, value]) => ({ speaker, value }))
      .sort((a, b) => b.value - a.value);
    const first = sortedOverlaps[0]?.value ?? 0;
    const second = sortedOverlaps[1]?.value ?? 0;
    const multiSpeakerLikely = first > 0 && second / first >= 0.35;

    const clauses = splitTextIntoClauses(seg.text);
    if (multiSpeakerLikely && clauses.length >= 2 && segDuration >= 2.5) {
      const totalChars = Math.max(1, clauses.reduce((acc, c) => acc + c.length, 0));
      let cursor = seg.start;
      const out: {
        start: number;
        end: number;
        text: string;
        speaker: string;
        speaker_conflict: boolean;
        speaker_confidence: number;
        speaker_assignment: 'default' | 'overlap' | 'midpoint' | 'nearest';
      }[] = [];

      for (let i = 0; i < clauses.length; i++) {
        const clause = clauses[i];
        const ratio = clause.length / totalChars;
        const next = i === clauses.length - 1 ? seg.end : cursor + segDuration * ratio;
        const assign = assignSpeakerForWindow(cursor, next);
        out.push({
          start: Number(cursor.toFixed(2)),
          end: Number(next.toFixed(2)),
          text: clause,
          ...assign,
        });
        cursor = next;
      }
      return out;
    }

    const assign = assignSpeakerForWindow(seg.start, seg.end);
    return [{ ...seg, ...assign }];
  });
}

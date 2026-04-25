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

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((x) => String(x ?? '').trim()).filter(Boolean);
}

export function buildMeetingExportText(meeting: Record<string, unknown>): { txt: string; md: string } {
  const title = String(meeting.title ?? 'Réunion');
  const date = String(meeting.meetingDate ?? meeting.meeting_date ?? '');
  const participants = String(meeting.participants ?? '');
  const transcript = String(meeting.transcript ?? '');

  const summary = safeJsonParse(meeting.summary);
  const summaryContext = String(summary?.context ?? '');
  const summaryPoints = asStringArray(summary?.key_points);
  const summaryModel = String(summary?.model ?? '');

  const structured = safeJsonParse(meeting.structured);
  const actions = asStringArray(structured?.actions);
  const decisions = asStringArray(structured?.decisions);

  const txtParts: string[] = [];
  txtParts.push(`Titre: ${title}`);
  if (date) txtParts.push(`Date: ${date}`);
  if (participants) txtParts.push(`Participants: ${participants}`);
  if (summaryModel) txtParts.push(`Modele: ${summaryModel}`);
  txtParts.push('');
  if (summaryContext) {
    txtParts.push('Resume');
    txtParts.push(summaryContext);
    txtParts.push('');
  }
  if (summaryPoints.length > 0) {
    txtParts.push('Points cles');
    txtParts.push(...summaryPoints.map((p) => `- ${p}`));
    txtParts.push('');
  }
  if (actions.length > 0) {
    txtParts.push('Actions');
    txtParts.push(...actions.map((a) => `- ${a}`));
    txtParts.push('');
  }
  if (decisions.length > 0) {
    txtParts.push('Decisions');
    txtParts.push(...decisions.map((d) => `- ${d}`));
    txtParts.push('');
  }
  if (transcript) {
    txtParts.push('Transcription');
    txtParts.push(transcript);
  }

  const mdParts: string[] = [];
  mdParts.push(`# ${title}`);
  if (date) mdParts.push(`- **Date**: ${date}`);
  if (participants) mdParts.push(`- **Participants**: ${participants}`);
  if (summaryModel) mdParts.push(`- **Modele**: ${summaryModel}`);
  mdParts.push('');
  if (summaryContext) {
    mdParts.push('## Resume');
    mdParts.push(summaryContext);
    mdParts.push('');
  }
  if (summaryPoints.length > 0) {
    mdParts.push('## Points cles');
    mdParts.push(...summaryPoints.map((p) => `- ${p}`));
    mdParts.push('');
  }
  if (actions.length > 0) {
    mdParts.push('## Actions');
    mdParts.push(...actions.map((a) => `- ${a}`));
    mdParts.push('');
  }
  if (decisions.length > 0) {
    mdParts.push('## Decisions');
    mdParts.push(...decisions.map((d) => `- ${d}`));
    mdParts.push('');
  }
  if (transcript) {
    mdParts.push('## Transcription');
    mdParts.push(transcript);
  }

  return { txt: txtParts.join('\n').trim() + '\n', md: mdParts.join('\n').trim() + '\n' };
}

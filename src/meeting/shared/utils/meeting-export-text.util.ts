import {
  formatExportTime,
  normalizeMeetingForExport,
  type DiarizedTurn,
  type NormalizedMeetingExport,
} from './meeting-export-data.util';

function repeatChar(char: string, count: number): string {
  return char.repeat(Math.max(0, count));
}

function wrapPlainBlock(title: string, lines: string[], width = 72): string[] {
  const out: string[] = [];
  const rule = repeatChar('─', width);
  out.push(rule);
  out.push(title.toUpperCase());
  out.push(rule);
  out.push(...lines);
  out.push('');
  return out;
}

function bulletLines(items: string[], prefix = '- '): string[] {
  return items.map((item) => `${prefix}${item}`);
}

function buildTranscriptTxt(turns: DiarizedTurn[], plainTranscript: string): string[] {
  if (turns.length > 0) {
    const lines: string[] = [];
    for (const turn of turns) {
      const time = formatExportTime(turn.start);
      lines.push(`[${time}] ${turn.speaker}`);
      lines.push(`  ${turn.text}`);
      lines.push('');
    }
    return lines;
  }
  if (plainTranscript.trim()) {
    return [plainTranscript.trim(), ''];
  }
  return [];
}

function buildTranscriptMd(turns: DiarizedTurn[], plainTranscript: string): string[] {
  if (turns.length > 0) {
    const lines: string[] = [];
    for (const turn of turns) {
      const time = formatExportTime(turn.start);
      lines.push(`**${turn.speaker}** · \`${time}\``);
      lines.push('');
      lines.push(`> ${turn.text.replace(/\n/g, '\n> ')}`);
      lines.push('');
    }
    return lines;
  }
  if (plainTranscript.trim()) {
    return [plainTranscript.trim(), ''];
  }
  return [];
}

function buildMetadataTable(data: NormalizedMeetingExport): string[] {
  return [
    '| Information | Détail |',
    '| --- | --- |',
    `| **Date de la réunion** | ${data.dateFormatted} |`,
    `| **Participants** | ${data.participants} |`,
    `| **Langue détectée** | ${data.detectedLanguage} |`,
    `| **Modèle IA** | ${data.model} |`,
    `| **Durée estimée** | ${data.durationLabel} |`,
    `| **Généré le** | ${data.generatedAt} |`,
    '',
  ];
}

function buildMetadataPlain(data: NormalizedMeetingExport): string[] {
  return [
    `Date de la réunion : ${data.dateFormatted}`,
    `Participants      : ${data.participants}`,
    `Langue détectée   : ${data.detectedLanguage}`,
    `Modèle IA         : ${data.model}`,
    `Durée estimée     : ${data.durationLabel}`,
    `Généré le         : ${data.generatedAt}`,
    '',
  ];
}

function buildSummarySections(data: NormalizedMeetingExport): {
  txt: string[];
  md: string[];
  hasSummary: boolean;
} {
  const txt: string[] = [];
  const md: string[] = [];
  const summary = data.summary;
  if (!summary) return { txt, md, hasSummary: false };

  if (summary.context) {
    txt.push(...wrapPlainBlock('Résumé — Contexte', [summary.context]));
    md.push('## Résumé', '', '### Contexte', '', summary.context, '');
  } else {
    md.push('## Résumé', '');
  }

  if (summary.key_points.length > 0) {
    txt.push(...wrapPlainBlock('Points clés', bulletLines(summary.key_points)));
    md.push('### Points clés', '', ...bulletLines(summary.key_points), '');
  }

  return { txt, md, hasSummary: Boolean(summary.context || summary.key_points.length > 0) };
}

function buildStructuredSections(data: NormalizedMeetingExport): {
  txt: string[];
  md: string[];
  hasStructured: boolean;
} {
  const txt: string[] = [];
  const md: string[] = [];
  const structured = data.structured;
  if (!structured) return { txt, md, hasStructured: false };

  const blocks: { title: string; items: string[] }[] = [
    { title: 'Actions à mener', items: structured.actions },
    { title: 'Décisions prises', items: structured.decisions },
    { title: 'Points clés (synthèse)', items: structured.key_points },
  ].filter((b) => b.items.length > 0);

  if (blocks.length === 0) return { txt, md, hasStructured: false };

  md.push('## Synthèse structurée', '');

  for (const block of blocks) {
    txt.push(...wrapPlainBlock(block.title, bulletLines(block.items)));
    md.push(`### ${block.title}`, '', ...bulletLines(block.items), '');
  }

  return { txt, md, hasStructured: true };
}

function buildTranscriptSections(data: NormalizedMeetingExport): {
  txt: string[];
  md: string[];
  hasTranscript: boolean;
} {
  const transcriptTxt = buildTranscriptTxt(data.diarizedTranscript, data.plainTranscript);
  const transcriptMd = buildTranscriptMd(data.diarizedTranscript, data.plainTranscript);
  if (transcriptTxt.length === 0 && transcriptMd.length === 0) {
    return { txt: [], md: [], hasTranscript: false };
  }

  return {
    txt: wrapPlainBlock('Transcription', transcriptTxt),
    md: ['## Transcription', '', ...transcriptMd],
    hasTranscript: true,
  };
}

export function buildMeetingExportText(meeting: Record<string, unknown>): { txt: string; md: string } {
  const data = normalizeMeetingForExport(meeting);

  const summaryParts = buildSummarySections(data);
  const structuredParts = buildStructuredSections(data);
  const transcriptParts = buildTranscriptSections(data);

  const tocLines: string[] = [];
  if (summaryParts.hasSummary) tocLines.push('1. Résumé');
  if (structuredParts.hasStructured) tocLines.push(`${tocLines.length + 1}. Synthèse structurée`);
  if (transcriptParts.hasTranscript) tocLines.push(`${tocLines.length + 1}. Transcription`);

  const txtParts: string[] = [
    repeatChar('═', 72),
    `COMPTE RENDU DE RÉUNION`,
    data.title,
    repeatChar('═', 72),
    '',
    ...buildMetadataPlain(data),
  ];

  if (tocLines.length > 0) {
    txtParts.push('SOMMAIRE', ...tocLines.map((l) => `  ${l}`), '');
  }

  txtParts.push(...summaryParts.txt, ...structuredParts.txt, ...transcriptParts.txt);
  txtParts.push(repeatChar('─', 72), 'Document généré par Meeting AI', '');

  const mdParts: string[] = [
    `# Compte rendu — ${data.title}`,
    '',
    `> Document généré par **Meeting AI** le ${data.generatedAt}.`,
    '',
    ...buildMetadataTable(data),
    '---',
    '',
  ];

  if (tocLines.length > 0) {
    mdParts.push('## Sommaire', '');
    if (summaryParts.hasSummary) mdParts.push('- [Résumé](#résumé)');
    if (structuredParts.hasStructured) mdParts.push('- [Synthèse structurée](#synthèse-structurée)');
    if (transcriptParts.hasTranscript) mdParts.push('- [Transcription](#transcription)');
    mdParts.push('', '---', '');
  }

  mdParts.push(...summaryParts.md);
  if (structuredParts.hasStructured) {
    if (summaryParts.hasSummary) mdParts.push('---', '');
    mdParts.push(...structuredParts.md);
  }
  if (transcriptParts.hasTranscript) {
    if (summaryParts.hasSummary || structuredParts.hasStructured) mdParts.push('---', '');
    mdParts.push(...transcriptParts.md);
  }

  mdParts.push('---', '', '*Fin du compte rendu — Meeting AI*', '');

  return {
    txt: txtParts.join('\n').trim() + '\n',
    md: mdParts.join('\n').trim() + '\n',
  };
}

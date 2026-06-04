import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import {
  formatExportTime,
  normalizeMeetingForExport,
  type DiarizedTurn,
  type NormalizedMeetingExport,
} from '../meeting/shared/utils/meeting-export-data.util';

// ── Palette ───────────────────────────────────────────────────────────────────
const C = {
  primary:     '#025C91',
  primaryDark: '#013d61',
  accent:      '#2E86C1',
  success:     '#1E8449',
  warn:        '#B7950B',
  text:        '#1A1A1A',
  muted:       '#666666',
  light:       '#F4F6F8',
  lightAlt:    '#EAF2F8',
  border:      '#D5D8DC',
  white:       '#FFFFFF',
};

const SPEAKER_COLORS = ['#025C91', '#1E8449', '#7D3C98', '#CA6F1E', '#117A65', '#884EA0'];

@Injectable()
export class PdfService {

  async generateMeetingPdf(meeting: Record<string, unknown>): Promise<Buffer> {
    const data = normalizeMeetingForExport(meeting);

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({
        size:    'A4',
        margins: { top: 0, bottom: 50, left: 40, right: 40 },
        info: {
          Title:   data.title || 'Compte Rendu de Réunion',
          Author:  'Meeting AI',
          Subject: 'Compte rendu automatique de réunion',
        },
        autoFirstPage: true,
        bufferPages: true,
      });

      const chunks: Buffer[] = [];
      doc.on('data',  chunk  => chunks.push(chunk));
      doc.on('end',   ()     => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      this._build(doc, data);

      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        this._drawFooter(doc, i - range.start + 1, data);
      }

      doc.end();
    });
  }

  private _build(doc: PDFKit.PDFDocument, data: NormalizedMeetingExport): void {
    this._drawHeader(doc, data);
    this._drawMetaBar(doc, data);
    this._drawToc(doc, data);

    doc.moveDown(0.4);

    if (data.summary?.context || data.summary?.key_points?.length) {
      this._drawSummarySection(doc, data.summary!);
      doc.moveDown(0.6);
    }

    if (data.structured) {
      this._drawStructuredSection(doc, data.structured);
      doc.moveDown(0.6);
    }

    const hasTranscript =
      data.diarizedTranscript.length > 0 || data.plainTranscript.trim().length > 0;
    if (hasTranscript) {
      this._drawTranscriptSection(doc, data);
    }
  }

  private _drawHeader(doc: PDFKit.PDFDocument, data: NormalizedMeetingExport): void {
    const W = doc.page.width;

    doc.rect(0, 0, W, 108).fill(C.primary);
    doc.rect(0, 102, W, 6).fill(C.accent);

    doc.fillColor(C.white)
       .font('Helvetica')
       .fontSize(10)
       .text('COMPTE RENDU DE RÉUNION', 40, 20, { align: 'center', width: W - 80 });

    doc.fillColor(C.white)
       .font('Helvetica-Bold')
       .fontSize(22)
       .text(data.title, 40, 40, { align: 'center', width: W - 80 });

    doc.fillColor('#E8F4FC')
       .font('Helvetica')
       .fontSize(9)
       .text(
         `Langue : ${data.detectedLanguage} · Durée : ${data.durationLabel}`,
         40,
         82,
         { align: 'center', width: W - 80 },
       );

    doc.y = 118;
  }

  private _drawMetaBar(doc: PDFKit.PDFDocument, data: NormalizedMeetingExport): void {
    const W = doc.page.width;
    const items = [
      { label: 'Date',         value: data.dateFormatted },
      { label: 'Participants', value: data.participants },
      { label: 'Modèle IA',    value: data.model },
    ];
    const colW = (W - 80) / items.length;
    const barY = doc.y;

    doc.rect(40, barY, W - 80, 48).fill(C.light);
    doc.rect(40, barY, W - 80, 48).stroke(C.border).lineWidth(0.5);

    items.forEach((item, i) => {
      const x = 40 + i * colW + 10;
      doc.fillColor(C.muted).font('Helvetica').fontSize(8).text(item.label, x, barY + 8);
      doc.fillColor(C.text).font('Helvetica-Bold').fontSize(9.5)
         .text(item.value, x, barY + 20, { width: colW - 20 });
    });

    doc.y = barY + 58;
  }

  private _drawToc(doc: PDFKit.PDFDocument, data: NormalizedMeetingExport): void {
    const entries: string[] = [];
    if (data.summary?.context || data.summary?.key_points?.length) entries.push('Résumé');
    if (data.structured) entries.push('Synthèse structurée');
    if (data.diarizedTranscript.length > 0 || data.plainTranscript.trim()) {
      entries.push('Transcription');
    }
    if (entries.length === 0) return;

    doc.fillColor(C.muted).font('Helvetica-Bold').fontSize(9).text('Sommaire');
    doc.moveDown(0.3);
    entries.forEach((entry, i) => {
      doc.fillColor(C.primary).font('Helvetica-Bold').fontSize(10).text(`${i + 1}. `, { continued: true });
      doc.fillColor(C.text).font('Helvetica').fontSize(10).text(entry);
    });
    doc.moveDown(0.2);
  }

  private _drawSummarySection(
    doc: PDFKit.PDFDocument,
    summary: NonNullable<NormalizedMeetingExport['summary']>,
  ): void {
    this._drawSectionHeader(doc, 'RÉSUMÉ');

    if (summary.context) {
      this._ensureSpace(doc, 60);
      doc.fillColor(C.muted).font('Helvetica-Bold').fontSize(9).text('Contexte');
      doc.moveDown(0.25);
      doc.fillColor(C.text).font('Helvetica').fontSize(10.5)
         .text(summary.context, { align: 'justify', lineGap: 3 });
      doc.moveDown(0.5);
    }

    if (summary.key_points?.length) {
      doc.fillColor(C.muted).font('Helvetica-Bold').fontSize(9).text('Points clés');
      doc.moveDown(0.35);
      this._drawBulletList(doc, summary.key_points, C.primary);
    }
  }

  private _drawStructuredSection(
    doc: PDFKit.PDFDocument,
    structured: NonNullable<NormalizedMeetingExport['structured']>,
  ): void {
    this._drawSectionHeader(doc, 'SYNTHÈSE STRUCTURÉE');

    const groups: { label: string; color: string; items: string[] }[] = [
      { label: 'Actions à mener',        color: C.success, items: structured.actions ?? [] },
      { label: 'Décisions prises',       color: C.warn,    items: structured.decisions ?? [] },
      { label: 'Points clés (synthèse)', color: C.primary, items: structured.key_points ?? [] },
    ].filter(g => g.items.length > 0);

    for (const group of groups) {
      this._ensureSpace(doc, 40);
      const badgeW = Math.min(doc.widthOfString(group.label) + 24, doc.page.width - 80);
      const badgeY = doc.y;
      doc.rect(40, badgeY, badgeW, 18).fill(group.color);
      doc.fillColor(C.white).font('Helvetica-Bold').fontSize(9)
         .text(group.label, 50, badgeY + 4, { width: badgeW - 10 });

      doc.y = badgeY + 24;
      this._drawBulletList(doc, group.items, group.color);
      doc.y += 6;
    }
  }

  private _drawTranscriptSection(doc: PDFKit.PDFDocument, data: NormalizedMeetingExport): void {
    this._drawSectionHeader(doc, 'TRANSCRIPTION');

    if (data.diarizedTranscript.length > 0) {
      const speakerColors = new Map<string, string>();
      let colorIdx = 0;
      for (const turn of data.diarizedTranscript) {
        if (!speakerColors.has(turn.speaker)) {
          speakerColors.set(turn.speaker, SPEAKER_COLORS[colorIdx % SPEAKER_COLORS.length]);
          colorIdx += 1;
        }
        this._drawTranscriptTurn(doc, turn, speakerColors.get(turn.speaker)!);
      }
      return;
    }

    doc.fillColor(C.text).font('Helvetica').fontSize(10)
       .text(data.plainTranscript.slice(0, 120000), { align: 'justify', lineGap: 3 });
  }

  private _drawTranscriptTurn(doc: PDFKit.PDFDocument, turn: DiarizedTurn, color: string): void {
    const x = 40;
    const contentW = doc.page.width - 80;
    const innerW = contentW - 16;
    const text = turn.text.trim();
    if (!text) return;

    const headerH = 16;
    const textH = doc.heightOfString(text, { width: innerW, lineGap: 2 });
    const blockH = headerH + textH + 14;

    this._ensureSpace(doc, blockH + 8);

    const y = doc.y;
    doc.rect(x, y, contentW, blockH).fill(C.lightAlt);
    doc.rect(x, y, 4, blockH).fill(color);

    const timeStr = formatExportTime(turn.start);
    doc.fillColor(color).font('Helvetica-Bold').fontSize(9)
       .text(`${turn.speaker}  ·  ${timeStr}`, x + 12, y + 6, { width: innerW });

    doc.fillColor(C.text).font('Helvetica').fontSize(10)
       .text(text, x + 12, y + headerH + 2, { width: innerW, lineGap: 2 });

    doc.y = y + blockH + 8;
  }

  private _drawSectionHeader(doc: PDFKit.PDFDocument, title: string): void {
    this._ensureSpace(doc, 40);
    const W = doc.page.width - 80;
    const y = doc.y;

    doc.rect(40, y, W, 26).fill(C.primaryDark);
    doc.fillColor(C.white)
       .font('Helvetica-Bold')
       .fontSize(11)
       .text(title, 52, y + 7, { width: W - 24 });

    doc.y = y + 34;
  }

  private _drawBulletList(doc: PDFKit.PDFDocument, items: string[], color: string): void {
    for (const rawItem of items.slice(0, 300)) {
      const item = rawItem.trim();
      if (!item) continue;
      this._ensureSpace(doc, 18);
      doc.fillColor(color).font('Helvetica-Bold').fontSize(10).text('• ', { continued: true });
      doc.fillColor(C.text).font('Helvetica').fontSize(10).text(item, { align: 'left', lineGap: 2 });
      doc.moveDown(0.15);
    }
  }

  private _ensureSpace(doc: PDFKit.PDFDocument, needed: number): void {
    const bottom = doc.page.height - doc.page.margins.bottom - 10;
    if (doc.y + needed <= bottom) return;
    doc.addPage();
    doc.y = doc.page.margins.top;
  }

  private _drawFooter(doc: PDFKit.PDFDocument, pageNum: number, data: NormalizedMeetingExport): void {
    const prevX = doc.x;
    const prevY = doc.y;

    const W = doc.page.width;
    const y = doc.page.height - 44;

    doc.save();
    doc.rect(0, y - 2, W, 42).fill(C.light);
    doc.moveTo(40, y - 2).lineTo(W - 40, y - 2).stroke(C.border).lineWidth(0.5);

    doc.fillColor(C.muted).font('Helvetica').fontSize(8)
       .text(
         `${data.title} · Généré le ${data.generatedAt} · Meeting AI`,
         40,
         y + 8,
         { width: W - 120, lineBreak: false },
       );

    doc.fillColor(C.muted).font('Helvetica').fontSize(8)
       .text(`Page ${pageNum}`, 0, y + 8, { width: W - 40, align: 'right', lineBreak: false });

    doc.restore();
    doc.x = prevX;
    doc.y = prevY;
  }
}

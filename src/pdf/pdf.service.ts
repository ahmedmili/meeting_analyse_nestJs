import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';

// ── Palette ───────────────────────────────────────────────────────────────────
const C = {
  primary:    '#025C91',
  primaryDark:'#013d61',
  accent:     '#2E86C1',
  speakerA:   '#025C91',
  speakerB:   '#1E8449',
  success:    '#1E8449',
  warn:       '#B7950B',
  text:       '#1A1A1A',
  muted:      '#666666',
  light:      '#F4F6F8',
  border:     '#D5D8DC',
  white:      '#FFFFFF',
  bullet:     '#025C91',
};

// ── Types internes ────────────────────────────────────────────────────────────
interface DiarizedTurn {
  start:   number;
  end:     number;
  speaker: string;
  text:    string;
}

interface MeetingSummary {
  title:        string;
  date:         string;
  participants: string;
  model:        string;
  context:      string;
  key_points:   string[];
}

interface MeetingStructured {
  key_points: string[];
  actions:    string[];
  decisions:  string[];
}

@Injectable()
export class PdfService {

  // ── Entrée publique ─────────────────────────────────────────────────────────

  async generateMeetingPdf(meeting: Record<string, unknown>): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({
        size:    'A4',
        margins: { top: 0, bottom: 50, left: 40, right: 40 },
        info: {
          Title:   (meeting.title as string) || 'Compte Rendu de Réunion',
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

      this._build(doc, meeting);

      // Dessiner les footers après génération complète (évite les boucles pageAdded)
      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        this._drawFooter(doc, i - range.start + 1);
      }

      doc.end();
    });
  }

  // ── Construction du document ────────────────────────────────────────────────

  private _build(doc: PDFKit.PDFDocument, meeting: Record<string, unknown>): void {
    const summary    = this._normalizeSummary(meeting.summary);
    const structured = this._normalizeStructured(meeting.structured);
    const transcript = this._parseDiarized(meeting.diarized_transcript) ??
                       (meeting.transcript ? this._safeText(meeting.transcript, 20000) : null);

    this._drawHeader(doc, meeting, summary);
    this._drawMetaBar(doc, meeting, summary);

    let y = doc.y + 14;
    doc.y = y;

    if (transcript) {
      y = this._drawTranscriptSection(doc, transcript);
      doc.y = y + 10;
    }

    if (summary?.context || summary?.key_points?.length) {
      y = this._drawSummarySection(doc, summary!);
      doc.y = y + 10;
    }

    if (structured &&
        (structured.key_points?.length || structured.actions?.length || structured.decisions?.length)) {
      this._drawStructuredSection(doc, structured);
    }
  }

  // ── En-tête bleu ───────────────────────────────────────────────────────────

  private _drawHeader(
    doc: PDFKit.PDFDocument,
    meeting: Record<string, unknown>,
    summary: MeetingSummary | undefined,
  ): void {
    const W = doc.page.width;

    // Bande de fond
    doc.rect(0, 0, W, 100).fill(C.primary);

    // Bandeau décoratif bas de header
    doc.rect(0, 95, W, 5).fill(C.accent);

    // Titre du document
    doc.fillColor(C.white)
       .font('Helvetica')
       .fontSize(10)
       .text('COMPTE RENDU DE RÉUNION', 40, 18, { align: 'center', width: W - 80 });

    const title = (summary?.title ?? meeting.title ?? 'Réunion') as string;
    doc.fillColor(C.white)
       .font('Helvetica-Bold')
       .fontSize(20)
       .text(title, 40, 36, { align: 'center', width: W - 80 });

    // Indicateur de langue
    const lang = (meeting.lang as string ?? 'fr').toUpperCase();
    doc.fillColor('#FFFFFF')
       .font('Helvetica')
       .fontSize(9)
       .text(`Langue : ${lang}`, 40, 78, { align: 'center', width: W - 80 });

    doc.y = 106;
  }

  // ── Barre de métadonnées ──────────────────────────────────────────────────

  private _drawMetaBar(
    doc: PDFKit.PDFDocument,
    meeting: Record<string, unknown>,
    summary: MeetingSummary | undefined,
  ): void {
    const W     = doc.page.width;
    const items = this._buildMeta(meeting, summary);
    const colW  = (W - 80) / items.length;

    doc.rect(40, doc.y, W - 80, 44).fill(C.light);
    doc.rect(40, doc.y, W - 80, 44).stroke(C.border).lineWidth(0.5);

    items.forEach((item, i) => {
      const x = 40 + i * colW + 8;
      const y = doc.y + 8;
      doc.fillColor(C.muted).font('Helvetica').fontSize(8).text(item.label, x, y);
      doc.fillColor(C.text).font('Helvetica-Bold').fontSize(9.5).text(item.value, x, y + 12, { width: colW - 16 });
    });

    doc.y += 56;
  }

  private _buildMeta(
    meeting: Record<string, unknown>,
    summary: MeetingSummary | undefined,
  ): { label: string; value: string }[] {
    const rawDate = summary?.date ?? meeting.meetingDate ?? meeting.meeting_date ?? '';
    const participants = summary?.participants ?? (meeting.participants as string) ?? '';
    const model = summary?.model ?? 'IA';

    return [
      { label: 'Date',         value: rawDate    ? String(rawDate)    : '—' },
      { label: 'Participants', value: participants ? String(participants) : '—' },
      { label: 'Modèle IA',   value: model       ? String(model)      : '—' },
    ];
  }

  // ── Section : Transcription ────────────────────────────────────────────────

  private _drawTranscriptSection(
    doc: PDFKit.PDFDocument,
    transcript: DiarizedTurn[] | string,
  ): number {
    this._drawSectionHeader(doc, 'TRANSCRIPTION');

    if (typeof transcript === 'string') {
      doc.fillColor(C.text).font('Helvetica').fontSize(10)
         .text(this._safeText(transcript, 120000), { align: 'justify', lineGap: 3 });
      return doc.y;
    }

    for (const turn of transcript) {
      const turnText = this._safeText(turn.text, 4000).trim();
      if (!turnText) continue;

      const timeStr = this._formatTime(turn.start);
      doc.fillColor(C.muted)
         .font('Helvetica-Bold')
         .fontSize(9)
         .text(`${turn.speaker}  (${timeStr})`);
      doc.fillColor(C.text)
         .font('Helvetica')
         .fontSize(10)
         .text(turnText, { align: 'left', lineGap: 2 });
      doc.moveDown(0.4);
    }

    return doc.y;
  }

  // ── Section : Résumé ──────────────────────────────────────────────────────

  private _drawSummarySection(doc: PDFKit.PDFDocument, summary: MeetingSummary): number {
    this._drawSectionHeader(doc, 'RÉSUMÉ');

    if (summary.context) {
      doc.fillColor(C.muted).font('Helvetica-Bold').fontSize(9).text('Contexte');
      doc.moveDown(0.3);
      const contextText = this._safeText(summary.context, 30000);
      doc.fillColor(C.text).font('Helvetica').fontSize(10.5)
         .text(contextText, { align: 'justify', lineGap: 3 });
      doc.moveDown(0.6);
    }

    if (summary.key_points?.length) {
      doc.fillColor(C.muted).font('Helvetica-Bold').fontSize(9).text('Points clés');
      doc.moveDown(0.4);
      this._drawBulletList(doc, summary.key_points, C.primary);
    }

    return doc.y;
  }

  // ── Section : Sortie structurée ────────────────────────────────────────────

  private _drawStructuredSection(doc: PDFKit.PDFDocument, structured: MeetingStructured): void {
    this._drawSectionHeader(doc, 'SORTIE STRUCTURÉE');

    const W = doc.page.width - 80;
    const groups: { label: string; color: string; items: string[] }[] = [
      { label: 'Points clés', color: C.primary, items: structured.key_points ?? [] },
      { label: 'Actions',     color: C.success,  items: structured.actions    ?? [] },
      { label: 'Décisions',   color: C.warn,     items: structured.decisions  ?? [] },
    ].filter(g => g.items.length > 0);

    for (const group of groups) {
      // Badge titre de groupe
      const badgeW  = doc.widthOfString(group.label) + 20;
      const badgeY  = doc.y;
      doc.rect(40, badgeY, badgeW, 18).fill(group.color);
      doc.fillColor(C.white).font('Helvetica-Bold').fontSize(9)
         .text(group.label, 50, badgeY + 4, { width: badgeW - 10 });

      doc.y = badgeY + 24;
      this._drawBulletList(doc, group.items, group.color);
      doc.y += 4;
    }
  }

  // ── Helpers de dessin ─────────────────────────────────────────────────────

  private _drawSectionHeader(doc: PDFKit.PDFDocument, title: string): void {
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
      const item = this._safeText(rawItem, 3000).trim();
      if (!item) continue;
      doc.fillColor(color).font('Helvetica-Bold').fontSize(10).text('• ', { continued: true });
      doc.fillColor(C.text).font('Helvetica').fontSize(10).text(item, { align: 'left', lineGap: 2 });
      doc.moveDown(0.2);
    }
  }

  private _drawFooter(doc: PDFKit.PDFDocument, pageNum: number): void {
    // Important: préserver la position du curseur pour éviter
    // d'impacter le flux de texte principal (sinon boucles de pages).
    const prevX = doc.x;
    const prevY = doc.y;

    const W = doc.page.width;
    const y = doc.page.height - 44;

    doc.save();
    doc.rect(0, y - 2, W, 42).fill(C.light);
    doc.moveTo(40, y - 2).lineTo(W - 40, y - 2).stroke(C.border).lineWidth(0.5);

    const generated = new Date().toLocaleDateString('fr-FR', {
      day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
    });

    doc.fillColor(C.muted).font('Helvetica').fontSize(8)
       .text(`Généré le ${generated} · Meeting AI`, 40, y + 8, { width: W - 120, lineBreak: false });

    doc.fillColor(C.muted).font('Helvetica').fontSize(8)
       .text(`Page ${pageNum}`, 0, y + 8, { width: W - 40, align: 'right', lineBreak: false });

    doc.restore();
    doc.x = prevX;
    doc.y = prevY;
  }

  // ── Utilitaires ────────────────────────────────────────────────────────────

  private _parseDiarized(raw: unknown): DiarizedTurn[] | null {
    if (!raw) return null;
    try {
      const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (!Array.isArray(arr) || arr.length === 0) return null;
      const turns = arr
        .map((t: any) => ({
          start: typeof t?.start === 'number' ? t.start : 0,
          end: typeof t?.end === 'number' ? t.end : 0,
          speaker: this._safeText(t?.speaker, 60),
          text: this._safeText(t?.text, 1500),
        }))
        .filter((t: DiarizedTurn) => t.text.trim().length > 0);
      return turns.slice(0, 2000);
    } catch {
      return null;
    }
  }

  private _formatTime(seconds: number): string {
    if (!seconds && seconds !== 0) return '';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  private _safeText(value: unknown, maxLen: number): string {
    const str = typeof value === 'string' ? value : String(value ?? '');
    if (str.length <= maxLen) return str;
    return `${str.slice(0, maxLen)}...`;
  }

  private _normalizeSummary(raw: unknown): MeetingSummary | undefined {
    if (!raw) return undefined;
    const s = (typeof raw === 'string' ? this._tryParseJson(raw) : raw) as any;
    if (!s || typeof s !== 'object') return undefined;
    return {
      title: this._safeText(s.title, 300),
      date: this._safeText(s.date, 120),
      participants: this._safeText(s.participants, 400),
      model: this._safeText(s.model, 120),
      context: this._safeText(s.context, 8000),
      key_points: Array.isArray(s.key_points) ? s.key_points.map((x: unknown) => this._safeText(x, 800)).slice(0, 120) : [],
    };
  }

  private _normalizeStructured(raw: unknown): MeetingStructured | undefined {
    if (!raw) return undefined;
    const s = (typeof raw === 'string' ? this._tryParseJson(raw) : raw) as any;
    if (!s || typeof s !== 'object') return undefined;
    return {
      key_points: Array.isArray(s.key_points) ? s.key_points.map((x: unknown) => this._safeText(x, 800)).slice(0, 120) : [],
      actions: Array.isArray(s.actions) ? s.actions.map((x: unknown) => this._safeText(x, 800)).slice(0, 120) : [],
      decisions: Array.isArray(s.decisions) ? s.decisions.map((x: unknown) => this._safeText(x, 800)).slice(0, 120) : [],
    };
  }

  private _tryParseJson(raw: string): unknown {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
}

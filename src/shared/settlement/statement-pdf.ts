/** The seller statement as a PDF, drawn from the snapshot stored when the month was closed. */
import PDFDocument from 'pdfkit';
import { BODY_FONT_FILE, BOLD_FONT_FILE, formatIstDate } from '@/shared/invoicing/pdf.js';
import type { PlatformEntity } from '@/shared/platform-entity.js';
import type { RetailerStatement } from './retailer-statement.js';

const rupees = (paise: number) => `${paise < 0 ? '−' : ''}₹${(Math.abs(paise) / 100).toFixed(2)}`;

export function renderStatementPdf(input: {
  statement: RetailerStatement;
  platform: PlatformEntity;
  seller: { legalName: string; gstin: string; address: string };
}): Promise<Buffer> {
  const { statement: s, platform, seller } = input;
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40, font: BODY_FONT_FILE });
    doc.registerFont('Body', BODY_FONT_FILE);
    doc.registerFont('Bold', BOLD_FONT_FILE);
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.font('Bold').fontSize(16).text(`Account statement ${s.period}`);
    doc.font('Body').fontSize(9).moveDown(0.5);
    doc.text(`${platform.name} · GSTIN ${platform.gstin} · ${platform.address}`);
    doc.text(`To: ${seller.legalName} · GSTIN ${seller.gstin} · ${seller.address}`);
    doc.moveDown();

    /** One row: a label on the left and an amount on the right, on a new page when this one is full. */
    const row = (label: string, amount: string, bold = false) => {
      if (doc.y > 770) doc.addPage();
      const y = doc.y;
      doc.font(bold ? 'Bold' : 'Body').fontSize(9).text(label, 40, y, { width: 400 });
      const after = doc.y;
      doc.text(amount, 450, y, { width: 105, align: 'right' });
      doc.y = Math.max(after, doc.y) + 2;
      doc.x = 40;
    };

    row('Owed to you at the start of the month', rupees(s.openingPaise), true);
    if (s.correctionPaise !== 0) row('Changes to earlier months', rupees(s.correctionPaise));
    for (const l of s.lines) row(`${formatIstDate(new Date(l.at))}  ${l.label}`, rupees(l.amountPaise));
    row('Owed to you at the end of the month', rupees(s.closingPaise), true);

    doc.moveDown();
    row('How the sales in this month were settled', '', true);
    row('Sales', rupees(s.totals.salesPaise));
    row('ClosetX commission', rupees(-s.totals.commissionPaise));
    row('GST on commission', rupees(-s.totals.commissionTaxPaise));
    row('TCS collected under GST', rupees(-s.totals.tcsPaise));
    row('TDS deducted under 194-O', rupees(-s.totals.tdsPaise));
    row('Cash you already collected', rupees(-s.totals.storeCashHeldPaise));
    row('Other refunds', rupees(-s.totals.refundsPaise));
    if (s.underReviewPaise !== 0) row('Older unpaid sales from before settlement started (not included above)', rupees(s.underReviewPaise));
    doc.end();
  });
}

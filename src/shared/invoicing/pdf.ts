/**
 * PDF layout for every GST document (tax invoice, supplementary, counter bill, commission invoice,
 * credit note) and the billing statement. Pure: it draws what it is given and reads no database.
 * Callers build the input from the STORED document rows (see render.ts), never from the order.
 *
 * Text is set in an embedded Noto Sans (SIL OFL, assets/fonts) because the built-in PDF fonts have no
 * rupee sign. The font files ship with the repo; the Docker image copies the whole tree, and the path
 * below resolves to the same `assets/` directory from both `src/` and the compiled `dist/`.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';

const FONT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../assets/fonts');
export const BODY_FONT_FILE = path.join(FONT_DIR, 'NotoSans-Regular.ttf');
export const BOLD_FONT_FILE = path.join(FONT_DIR, 'NotoSans-Bold.ttf');

export type InvoiceLine = {
  description: string;
  hsn: string | null;
  qty: number;
  unitPricePaise: number;
  gstRateBp: number;
  taxableValuePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
};

export type InvoiceRenderInput = {
  title: string; // "TAX INVOICE", "SUPPLEMENTARY INVOICE", "CREDIT NOTE"
  number: string;
  issuedAt: Date;
  store: {
    legalName: string;
    address: string;
    gstin: string;
    stateCode: string;
  };
  consumer: {
    name: string;
    billingAddress: string;
    gstin: string | null;
  };
  lines: InvoiceLine[];
  totals: {
    subtotalPaise: number;
    discountPaise: number;
    taxableValuePaise: number;
    cgstPaise: number;
    sgstPaise: number;
    igstPaise: number;
    /** Shown only when given (a billing statement). GST documents leave it out: TCS is never charged to the buyer. */
    tcsPaise?: number;
    roundOffPaise?: number;
    grandTotalPaise: number;
    /** Part of the total ClosetX pays the seller (a ClosetX-funded discount and the GST on it). */
    paidByPlatformPaise?: number;
  };
  footer?: string;
  /** Reference to parent invoice number — only for credit notes. */
  parentInvoiceNumber?: string;
  /** Reason — only for credit notes. */
  reason?: string;
};

const rupees = (paise: number) => `₹${(paise / 100).toFixed(2)}`;

/** The date in India, as printed on the document: 21 Dec 2026. */
export function formatIstDate(at: Date): string {
  return new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' })
    .format(at)
    .replace(/,/g, '');
}

export function renderInvoicePdf(input: InvoiceRenderInput): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40, font: BODY_FONT_FILE });
    doc.registerFont('Body', BODY_FONT_FILE);
    doc.registerFont('Bold', BOLD_FONT_FILE);
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // Header
    doc.fontSize(18).text(input.title, { align: 'center' });
    doc.moveDown(0.3);
    doc.fontSize(10).text(`Number: ${input.number}`, { align: 'center' });
    doc.text(`Date: ${formatIstDate(input.issuedAt)}`, { align: 'center' });
    if (input.parentInvoiceNumber) {
      doc.text(`Against invoice: ${input.parentInvoiceNumber}`, { align: 'center' });
    }
    doc.moveDown();

    // Store + consumer block
    const colY = doc.y;
    doc.fontSize(10).font('Bold').text('Issued by (Seller)', 40, colY);
    doc.font('Body').text(input.store.legalName, 40, colY + 14);
    doc.text(input.store.address, 40, colY + 28, { width: 240 });
    doc.text(`GSTIN: ${input.store.gstin}`, 40, doc.y + 4);
    doc.text(`State code: ${input.store.stateCode}`);

    const consumerY = colY;
    doc.font('Bold').text('Billed to (Consumer)', 320, consumerY);
    doc.font('Body').text(input.consumer.name, 320, consumerY + 14);
    doc.text(input.consumer.billingAddress, 320, consumerY + 28, { width: 230 });
    if (input.consumer.gstin) {
      doc.text(`GSTIN: ${input.consumer.gstin}`, 320, doc.y + 4);
    }

    doc.moveDown(2);
    if (input.reason) {
      doc.font('Body').text(`Reason: ${input.reason}`);
      doc.moveDown(0.5);
    }

    // Items table
    const tableTop = doc.y + 10;
    const cols = ['Description', 'HSN', 'Qty', 'Rate', 'GST%', 'Taxable', 'CGST', 'SGST', 'IGST', 'Total'];
    const colWidths = [110, 50, 30, 50, 35, 55, 45, 45, 45, 55];
    const colX: number[] = [];
    let runX = 40;
    for (const w of colWidths) {
      colX.push(runX);
      runX += w;
    }

    doc.fontSize(8).font('Bold');
    cols.forEach((c, i) => doc.text(c, colX[i]!, tableTop, { width: colWidths[i]!, align: 'left' }));
    doc.moveTo(40, tableTop + 12).lineTo(555, tableTop + 12).stroke();

    let rowY = tableTop + 16;
    doc.font('Body');
    for (const ln of input.lines) {
      const row = [
        ln.description,
        ln.hsn ?? '-',
        String(ln.qty),
        rupees(ln.unitPricePaise),
        `${(ln.gstRateBp / 100).toFixed(2)}%`,
        rupees(ln.taxableValuePaise),
        rupees(ln.cgstPaise),
        rupees(ln.sgstPaise),
        rupees(ln.igstPaise),
        rupees(ln.totalPaise),
      ];
      const lineHeight = 20;
      row.forEach((cell, i) =>
        doc.text(cell, colX[i]!, rowY, { width: colWidths[i]!, align: 'left' }),
      );
      rowY += lineHeight;
      if (rowY > 720) {
        doc.addPage();
        rowY = 40;
      }
    }
    doc.moveTo(40, rowY).lineTo(555, rowY).stroke();
    rowY += 10;

    // Totals
    const t = input.totals;
    const labels: Array<[string, number]> = [
      ['Subtotal', t.subtotalPaise],
      ['Discount', -t.discountPaise],
      ['Taxable value', t.taxableValuePaise],
      ['CGST', t.cgstPaise],
      ['SGST', t.sgstPaise],
      ['IGST', t.igstPaise],
      ...(t.roundOffPaise ? ([['Round off', t.roundOffPaise]] as Array<[string, number]>) : []),
      ...(t.tcsPaise ? ([['TCS', t.tcsPaise]] as Array<[string, number]>) : []),
      ['Total value of supply', t.grandTotalPaise],
      ...(t.paidByPlatformPaise
        ? ([
            ['Paid by ClosetX', -t.paidByPlatformPaise],
            ['Paid by customer', t.grandTotalPaise - t.paidByPlatformPaise],
          ] as Array<[string, number]>)
        : []),
    ];
    doc.fontSize(10);
    for (const [label, amount] of labels) {
      doc.text(label, 330, rowY, { width: 120, align: 'right' });
      doc.text(rupees(amount), 460, rowY, { width: 95, align: 'right' });
      rowY += 14;
    }

    rowY += 20;
    doc.fontSize(8).font('Body');
    doc.text(
      input.footer ??
        `Issued by ClosetX on behalf of ${input.store.legalName} under GSTIN ${input.store.gstin}.`,
      40,
      rowY,
      { width: 515, align: 'left' },
    );

    doc.end();
  });
}

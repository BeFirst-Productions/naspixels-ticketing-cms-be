// Files people download: a report as Excel or PDF (docs/SCAFFOLD.md §9) and a device's QR label as PNG or PDF.
import ExcelJS from "exceljs";
import pdfmake from "pdfmake";
import QRCode from "qrcode";

export type Col = { key: string; label: string; kind?: "num" | "hours" | "date" };
export type Report = { title: string; columns: Col[]; rows: Record<string, unknown>[] };

// the PDF's own fonts need no files (pdfmake asks the local policy about their names); nothing else is fetched or read from disk
const HELVETICA = { normal: "Helvetica", bold: "Helvetica-Bold", italics: "Helvetica-Oblique", bolditalics: "Helvetica-BoldOblique" };
const FONTS = new Set(Object.values(HELVETICA));
pdfmake.setFonts({ Helvetica: HELVETICA });
pdfmake.setUrlAccessPolicy(() => false);
pdfmake.setLocalAccessPolicy((path) => FONTS.has(path));

// the app's tokens (Frontend/app/globals.css) in sRGB: ink, muted, rule, paper-2 and the link green
const INK = "#1B1F1C", MUTED = "#626963", RULE = "#DDE0DD", SHADE = "#EFF2EF", GREEN = "#2E6A3B";
const UAE = 4 * 3600_000;
const when = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export function text(c: Col, v: unknown) {
  if (v === null || v === undefined) return "";
  if (c.kind === "date") return when.format(new Date(v as string));
  if (c.kind === "hours") return `${v} h`;
  return String(v);
}

export async function reportXlsx(r: Report, about: string): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "NAS Pixels service";
  // a sheet name is at most 31 characters, none of * ? : \ / [ ]
  const ws = wb.addWorksheet(r.title.replace(/[*?:\\/[\]]/g, "").slice(0, 31), { views: [{ state: "frozen", ySplit: 1 }] });
  const FMT = { date: "d mmm yyyy hh:mm", hours: '0.0" h"', num: "0" };
  ws.columns = r.columns.map((c) => ({
    header: c.label, key: c.key, style: c.kind ? { numFmt: FMT[c.kind] } : {},
    width: Math.min(50, Math.max(c.label.length, ...r.rows.map((row) => text(c, row[c.key]).length)) + 2),
  }));
  // Excel has no time zones: a date cell holds the UAE wall-clock time
  ws.addRows(r.rows.map((row) => Object.fromEntries(r.columns.map((c) => [c.key,
    c.kind === "date" && row[c.key] ? new Date(new Date(row[c.key] as string).getTime() + UAE) : row[c.key] ?? null]))));
  ws.getRow(1).font = { bold: true };
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: r.columns.length } };
  const info = wb.addWorksheet("About");
  info.addRows([["Report", r.title], ["Filters", about], ["Made", when.format(new Date())], ["By", "NAS Pixels service"]]);
  info.getColumn(1).font = { bold: true };
  info.getColumn(2).width = 80;
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const brand = (fontSize: number) => ({ text: [{ text: "NAS", color: GREEN }, { text: " Pixels", color: INK }], bold: true, fontSize });

export function reportPdf(r: Report, about: string): Promise<Buffer> {
  const right = (c: Col) => (c.kind && c.kind !== "date" ? "right" : "left");
  // numbers, dates and ticket numbers take what they need on one line; the words share the rest
  const tight = (c: Col) => !!c.kind || c.key === "ticketNo";
  return pdfmake.createPdf({
    pageSize: "A4", pageOrientation: r.columns.length > 6 ? "landscape" : "portrait", pageMargins: [40, 72, 40, 48],
    info: { title: r.title, author: "NAS Pixels service" },
    defaultStyle: { font: "Helvetica", fontSize: 9, color: INK },
    header: { margin: [40, 28, 40, 0], columns: [brand(14), { text: "Service report", alignment: "right", color: MUTED, margin: [0, 4, 0, 0] }] },
    footer: (page: number, pages: number) => ({
      margin: [40, 16, 40, 0], fontSize: 8, color: MUTED,
      columns: [`Made ${when.format(new Date())}`, { text: `Page ${page} of ${pages}`, alignment: "right" }],
    }),
    content: [
      { text: r.title, fontSize: 18, bold: true, margin: [0, 0, 0, 4] },
      { text: about, color: MUTED, margin: [0, 0, 0, 16] },
      r.rows.length ? {
        table: {
          headerRows: 1,
          widths: r.columns.map((c) => (tight(c) ? "auto" : "*")),
          body: [
            r.columns.map((c) => ({ text: c.label, bold: true, alignment: right(c) })),
            ...r.rows.map((row) => r.columns.map((c) => ({ text: text(c, row[c.key]), alignment: right(c), noWrap: tight(c) }))),
          ],
        },
        layout: {
          fillColor: (i: number) => (i === 0 ? SHADE : null),
          hLineWidth: (i: number) => (i === 0 ? 0 : 0.5), vLineWidth: () => 0, hLineColor: () => RULE,
          paddingLeft: () => 6, paddingRight: () => 6, paddingTop: () => 5, paddingBottom: () => 5,
        },
      } : { text: "No tickets match these filters.", color: MUTED },
    ],
  }).getBuffer();
}

export type Label = { name: string; model: string | null; serialNumber: string; customer: string; showroom: string };

export const qrPng = (url: string) => QRCode.toBuffer(url, { margin: 2, width: 1024, errorCorrectionLevel: "M" });

// 100 x 150 mm, a common sticker size; the QR code is about 70 mm across
export async function labelPdf(d: Label, url: string): Promise<Buffer> {
  const qr = await QRCode.toDataURL(url, { margin: 0, width: 800, errorCorrectionLevel: "M" });
  return pdfmake.createPdf({
    pageSize: { width: 283.46, height: 425.2 }, pageMargins: [24, 24, 24, 24],
    info: { title: `QR label, ${d.serialNumber}`, author: "NAS Pixels service" },
    defaultStyle: { font: "Helvetica", fontSize: 9, color: INK },
    content: [
      { columns: [brand(15), { text: "Service", alignment: "right", color: MUTED, fontSize: 11, margin: [0, 3, 0, 0] }] },
      { image: qr, width: 200, alignment: "center", margin: [0, 18, 0, 12] },
      { text: "Scan to report a problem", bold: true, fontSize: 13, alignment: "center", margin: [0, 0, 0, 16] },
      { canvas: [{ type: "line", x1: 0, y1: 0, x2: 235, y2: 0, lineWidth: 0.5, lineColor: RULE }], margin: [0, 0, 0, 10] },
      { text: d.name, bold: true, fontSize: 11, margin: [0, 0, 0, 3] },
      { text: [d.model, d.serialNumber].filter(Boolean).join(", "), color: MUTED, margin: [0, 0, 0, 2] },
      { text: `${d.customer}, ${d.showroom}`, color: MUTED },
    ],
  }).getBuffer();
}

import { readFileSync } from 'node:fs';
import path from 'node:path';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, rgb, type PDFFont, type PDFImage } from 'pdf-lib';
import type { Branch, Contract, Member, Package } from '@prisma/client';
import { fmtDate, todayVN } from '../../lib/dates';
import { prisma } from '../../lib/prisma';
import { getTemplate, type TemplateKey } from '../printing/routes';
import { hasUsageDeadline, isDepositContract, ptUsageDeadline } from './service';
import { htmlToRows, isHtml, type Row } from './htmlRows';

const FONT_DIR = path.resolve(process.cwd(), 'assets', 'fonts');
const PT_CATEGORIES = ['pt_1on1', 'pt_1on2', 'pt_group'];

export type PdfContract = Contract & { member: Member; package: Package; branch?: Branch | null };

const dmy = (d: Date | null | undefined) => {
  const s = fmtDate(d);
  return s ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}` : '-';
};
const vnd = (n: number) => `${n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')} đ`;

export function contractValues(c: PdfContract): Record<string, string> {
  const t = todayVN();
  return {
    chi_nhanh: c.branch?.name ?? '',
    ten_hoi_vien: c.member.name,
    ma_hoi_vien: c.member.code,
    sdt: c.member.phone,
    ma_hop_dong: c.code,
    goi_tap: c.packageName ?? c.package.name,
    ngay_bat_dau: dmy(c.startDate),
    ngay_het_han: dmy(c.endDate),
    han_su_dung: hasUsageDeadline(c.package.category) ? dmy(ptUsageDeadline(c.endDate, c.sessionsTotal)) : '-',
    tong_tien: vnd(c.totalAmount),
    da_thanh_toan: vnd(c.paidAmount),
    con_thieu: vnd(Math.max(0, c.totalAmount - c.paidAmount)),
    nhan_vien_sale: c.saleName ?? '-',
    pt_phu_trach: c.ptName ?? '-',
    ngay_in: `${t.slice(8, 10)}/${t.slice(5, 7)}/${t.slice(0, 4)}`,
    gioi_tinh: '-',
    ngay_sinh: '-',
    email: c.member.email ?? '-',
    so_buoi: c.sessionsTotal != null ? String(c.sessionsTotal) : '-',
    so_thang: '-',
    loai_hop_dong: c.renewedFromId ? 'Gia hạn' : 'Mới',
    han_thanh_toan: dmy(c.paymentDueDate),
    gia_tri_goi: vnd(c.totalAmount + c.discount),
    giam_gia: vnd(c.discount),
    phuong_thuc: '-',
    bao_luu_tu: '-',
    bao_luu_den: '-',
    phi_bao_luu: '-',
    so_buoi_con: '-',
    so_ngay_con: '-',
    so_ngay_bao_luu: '-',
    ly_do: '-',
    nguoi_nhan: '-',
    sdt_nguoi_nhan: '-',
    phi_chuyen_nhuong: '-',
  };
}

export const templateKeyFor = (c: PdfContract): TemplateKey => (isDepositContract(c) ? 'contract_deposit' : c.package.category === 'pt_group' ? 'contract_pt_group' : PT_CATEGORIES.includes(c.package.category) ? 'contract_pt' : 'contract_member');

const fill = (text: string, v: Record<string, string>) => text.replace(/\{\{(\w+)\}\}/g, (m, k: string) => v[k] ?? m);
const esc = (t: string) => t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c] as string);

function wrap(text: string, font: PDFFont, size: number, max: number): string[] {
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    if (!raw.trim()) {
      out.push('');
      continue;
    }
    let line = '';
    for (const w of raw.split(/(\s+)/)) {
      const next = line + w;
      if (line && font.widthOfTextAtSize(next.trimEnd(), size) > max) {
        out.push(line.trimEnd());
        line = w.trimStart();
      } else line = next;
    }
    out.push(line.trimEnd());
  }
  return out;
}

export async function contractPdf(c: PdfContract): Promise<Buffer> {
  const bundled = await prisma.contract.findMany({ where: { bundleOfId: c.id }, select: { code: true, packageName: true, durationDays: true, startDate: true, endDate: true, package: { select: { name: true } } }, orderBy: { createdAt: 'asc' } });
  const gift = (f: (g: (typeof bundled)[number]) => string) => (bundled.length ? bundled.map(f).join('; ') : '-');
  const months = (d: number | null) => (d ? `${Math.max(1, Math.round(d / 30))} tháng` : '-');
  const v = {
    ...contractValues(c),
    ma_hd_member_tang_kem: bundled.length ? bundled.map((b) => b.code).join(', ') : '-',
    ten_goi_tang_kem: gift((g) => g.packageName ?? g.package.name),
    thoi_han_tang_kem: gift((g) => `${months(g.durationDays)} (từ ${dmy(g.startDate)} đến ${dmy(g.endDate)})`),
  };
  return templatePdf(await getTemplate(templateKeyFor(c)), v, c.signatureData, c.signedAt);
}

type Laid = { lines?: string[]; bold?: boolean; center?: boolean; img?: { img: PDFImage; w: number; h: number } }[];

export interface PartySig { label: string; data: string; at: Date }

export async function templatePdf(tpl: { title: string; body: string }, v: Record<string, string>, signatureData: string | null, signedAt: Date | null, parties?: PartySig[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(readFileSync(path.join(FONT_DIR, 'BeVietnamPro-Regular.ttf')), { subset: true });
  const bold = await doc.embedFont(readFileSync(path.join(FONT_DIR, 'BeVietnamPro-Bold.ttf')), { subset: true });
  const W = 595;
  const H = 842;
  const M = 56;
  const size = 10.5;
  const lead = 16;
  let page = doc.addPage([W, H]);
  let y = H - M;
  const need = (h: number) => {
    if (y - h < M) {
      page = doc.addPage([W, H]);
      y = H - M;
    }
  };

  const footer = () => {
    const pages = doc.getPages();
    const code = v.ma_hop_dong || '';
    pages.forEach((pg, i) => {
      const t = `${code ? code + ' - ' : ''}Trang ${i + 1}/${pages.length}`;
      pg.drawText(t, { x: (W - font.widthOfTextAtSize(t, 8)) / 2, y: 28, size: 8, font, color: rgb(0.5, 0.5, 0.5) });
    });
  };

  if (isHtml(tpl.body)) {
    const safe = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, esc(x)]));
    const prepared: { row: Row; laid: Laid[]; offs: number[]; cols: number[]; rowH: number; heights: number[] }[] = [];
    for (const row of htmlToRows(fill(tpl.body, safe))) {
      const cw = W - 2 * M;
      const kv = row.length >= 2 && row.length <= 3 && row[0].length > 0 && row.slice(2).every((c) => !c.length) && row.every((c) => c.every((it) => it.kind === 'text' && !it.center));
      const cols = kv ? [cw / 3, (cw * 2) / 3] : row.map(() => cw / row.length);
      const offs = cols.map((_, i) => cols.slice(0, i).reduce((a, b) => a + b, 0));
      const laid = await Promise.all(
        row.map(async (items, ci) => {
          const colW = cols[ci] ?? cw / row.length;
          const parts: { lines?: string[]; bold?: boolean; center?: boolean; img?: { img: PDFImage; w: number; h: number } }[] = [];
          for (const it of items) {
            if (it.kind === 'text') parts.push({ lines: wrap(it.text, it.bold ? bold : font, size, colW - 8), bold: it.bold, center: it.center });
            else {
              const m = /^data:image\/(png|jpe?g);base64,(.+)$/s.exec(it.src);
              if (!m) continue;
              try {
                const bytes = Buffer.from(m[2], 'base64');
                const img = m[1] === 'png' ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
                const k = Math.min(colW / img.width, 110 / img.height, 1);
                parts.push({ img: { img, w: img.width * k, h: img.height * k } });
              } catch {
                continue;
              }
            }
          }
          return parts;
        }),
      );
      const heights = laid.map((parts) => parts.reduce((h, pt) => h + (pt.img ? pt.img.h + 4 : (pt.lines?.length ?? 0) * lead), 0));
      const rowH = Math.max(...heights, 0);
      if (rowH) prepared.push({ row, laid, offs, cols, rowH, heights });
    }
    const pageInner = H - 2 * M;
    const isHeading = (r: Row) => r.length === 1 && r[0].length === 1 && r[0][0].kind === 'text' && r[0][0].bold && r[0][0].text.length < 120;
    const lineSplit = (r: Row) => r.length === 1 && r[0].every((it) => it.kind === 'text');
    for (const [i, pr] of prepared.entries()) {
      const next = prepared[i + 1];
      const last = i === prepared.length - 2 && next && next.row.length > 1;
      if (isHeading(pr.row) && next) need(Math.min(pr.rowH + Math.min(next.rowH, 150), pageInner));
      else if (last) need(Math.min(pr.rowH + next.rowH, pageInner));
      else if (!lineSplit(pr.row)) need(Math.min(pr.rowH, pageInner));
      if (lineSplit(pr.row)) {
        const parts = pr.laid[0] ?? [];
        for (const pt of parts) {
          for (const line of pt.lines ?? []) {
            need(lead);
            if (line) {
              const f = pt.bold ? bold : font;
              const x = pt.center ? M + ((pr.cols[0] ?? 0) - f.widthOfTextAtSize(line, size)) / 2 : M + 4;
              page.drawText(line, { x, y: y - size, size, font: f, color: rgb(0.1, 0.1, 0.1) });
            }
            y -= lead;
          }
        }
        continue;
      }
      pr.laid.forEach((parts, ci) => {
        let cy = y;
        for (const pt of parts) {
          if (pt.img) {
            page.drawImage(pt.img.img, { x: M + (pr.offs[ci] ?? 0) + 4, y: cy - pt.img.h, width: pt.img.w, height: pt.img.h });
            cy -= pt.img.h + 4;
            continue;
          }
          for (const line of pt.lines ?? []) {
            if (line) {
              const f = pt.bold ? bold : font;
              const x = pt.center ? M + (pr.offs[ci] ?? 0) + ((pr.cols[ci] ?? 0) - f.widthOfTextAtSize(line, size)) / 2 : M + (pr.offs[ci] ?? 0) + 4;
              page.drawText(line, { x, y: cy - size, size, font: f, color: rgb(0.1, 0.1, 0.1) });
            }
            cy -= lead;
          }
        }
      });
      y -= pr.rowH;
    }
  } else {
    const title = fill(tpl.title, v);
    const tw = bold.widthOfTextAtSize(title, 16);
    page.drawText(title, { x: (W - tw) / 2, y: y - 16, size: 16, font: bold, color: rgb(0.07, 0.07, 0.07) });
    y -= 44;

    for (const line of wrap(fill(tpl.body, v), font, size, W - 2 * M)) {
      need(lead);
      if (line) page.drawText(line, { x: M, y: y - size, size, font, color: rgb(0.1, 0.1, 0.1) });
      y -= lead;
    }
  }

  if (parties?.length) {
    y -= 16;
    need(150);
    const colW = (W - 2 * M) / parties.length;
    for (const [i, pt] of parties.entries()) {
      const x = M + i * colW;
      page.drawText(pt.label, { x, y: y - size, size, font: bold });
      page.drawText(`Ký lúc: ${dmy(pt.at)}`, { x, y: y - size - 16, size: 9, font, color: rgb(0.4, 0.4, 0.4) });
      try {
        const m = /^data:image\/(png|jpe?g);base64,(.+)$/s.exec(pt.data);
        const bytes = Buffer.from(m ? m[2] : pt.data, 'base64');
        const isJpg = m ? m[1] !== 'png' : bytes[0] === 0xff;
        const img = isJpg ? await doc.embedJpg(bytes) : await doc.embedPng(bytes);
        const k = Math.min((colW - 16) / img.width, 90 / img.height, 1);
        page.drawImage(img, { x, y: y - 36 - img.height * k, width: img.width * k, height: img.height * k });
      } catch {
        page.drawText('(chữ ký lỗi)', { x, y: y - 50, size, font });
      }
    }
    footer();
    return Buffer.from(await doc.save());
  }

  y -= 16;
  need(150);
  page.drawText('Hội viên ký tên', { x: M, y: y - size, size, font: bold });
  if (signedAt) page.drawText(`Ký lúc: ${dmy(signedAt)}`, { x: M, y: y - size - 16, size: 9, font, color: rgb(0.4, 0.4, 0.4) });
  const sig = signatureData;
  if (sig) {
    try {
      const m = /^data:image\/(png|jpe?g);base64,(.+)$/s.exec(sig);
      const bytes = Buffer.from(m ? m[2] : sig, 'base64');
      const isJpg = m ? m[1] !== 'png' : bytes[0] === 0xff;
      const img = isJpg ? await doc.embedJpg(bytes) : await doc.embedPng(bytes);
      const s = Math.min(200 / img.width, 90 / img.height, 1);
      page.drawImage(img, { x: M, y: y - 36 - img.height * s, width: img.width * s, height: img.height * s });
    } catch {
      page.drawText(`Đã ký: ${sig.slice(0, 60)}`, { x: M, y: y - 50, size, font });
    }
  } else {
    page.drawText('(chưa ký)', { x: M, y: y - 50, size, font, color: rgb(0.5, 0.5, 0.5) });
  }
  footer();
  return Buffer.from(await doc.save());
}

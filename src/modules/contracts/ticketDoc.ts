import type { Contract, ContractTicket, Member, Package, Branch } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { getTemplate } from '../printing/routes';
import { contractValues, templatePdf, type PartySig } from './pdf';

type Full = Contract & { member: Member; package: Package; branch?: Branch | null };
interface Payload { until?: string; from?: string; to_member?: { name?: string; phone?: string; email?: string; dob?: string; id_number?: string; address?: string }; applied?: { from?: { name?: string; code?: string; phone?: string } } }

const dmy = (s: string | Date | null | undefined) => {
  const iso = s instanceof Date ? s.toISOString().slice(0, 10) : (s ?? '');
  return /^\d{4}-\d{2}-\d{2}/.test(iso) ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '-';
};
const vnd = (n: number) => `${Math.abs(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')} đ`;
const DAY = 86_400_000;

const UPGRADE_TPL = {
  title: 'PHIẾU NÂNG CẤP GÓI TẬP',
  body: 'TH GYM & FITNESS - {{chi_nhanh}}\n\nHợp đồng: {{ma_hop_dong}} - {{goi_tap}}\nHội viên: {{ten_hoi_vien}} (Mã: {{ma_hoi_vien}})\nKhách đóng thêm: {{phi_nang_cap}}\nGhi chú: {{ly_do}}',
};

export async function ticketTemplate(type: string) {
  if (type === 'freeze') return getTemplate('freeze_form');
  if (type === 'transfer') return getTemplate('transfer_form');
  if (type === 'upgrade') return getTemplate('upgrade_form');
  return UPGRADE_TPL;
}

export async function ticketValues(t: ContractTicket, c: Full): Promise<Record<string, string>> {
  const base = contractValues(c);
  const p = (t.payload ?? {}) as Payload;
  const reason = t.reason || '-';
  if (t.type === 'freeze') {
    const from = p.from ?? t.createdAt.toISOString().slice(0, 10);
    const evs = await prisma.contractEvent.findMany({ where: { contractId: c.id, type: { in: ['frozen', 'freeze_scheduled'] } }, select: { createdAt: true, diff: true } });
    const near = evs.sort((a, b) => Math.abs(a.createdAt.getTime() - t.createdAt.getTime()) - Math.abs(b.createdAt.getTime() - t.createdAt.getTime()))[0];
    const left = (near?.diff as { remaining_days?: number } | null)?.remaining_days;
    const days = p.until ? Math.max(0, Math.round((Date.parse(p.until) - Date.parse(from)) / DAY)) : null;
    return { ...base, bao_luu_tu: dmy(from), bao_luu_den: dmy(p.until), so_ngay_bao_luu: days != null ? String(days) : '-', so_ngay_con: left != null ? String(left) : '-', phi_bao_luu: vnd(t.fee), ly_do: reason };
  }
  if (t.type === 'transfer') {
    const f = p.applied?.from;
    return { ...base, ten_hoi_vien: f?.name ?? base.ten_hoi_vien, ma_hoi_vien: f?.code ?? base.ma_hoi_vien, sdt: f?.phone ?? base.sdt, nguoi_nhan: p.to_member?.name ?? c.member.name, sdt_nguoi_nhan: p.to_member?.phone ?? c.member.phone, nguoi_nhan_ngay_sinh: dmy(p.to_member?.dob), nguoi_nhan_cccd: p.to_member?.id_number ?? '-', nguoi_nhan_dia_chi: p.to_member?.address ?? '-', nguoi_nhan_email: p.to_member?.email ?? '-', phi_chuyen_nhuong: vnd(t.fee), ly_do: reason };
  }
  return { ...base, phi_nang_cap: vnd(Math.max(0, t.fee)), ngay_nang_cap: dmy(t.createdAt), ly_do: reason };
}

export async function ticketPdf(t: ContractTicket, c: Full, signature: string | null, signedAt: Date, parties?: PartySig[]): Promise<Buffer> {
  return templatePdf(await ticketTemplate(t.type), await ticketValues(t, c), signature, signedAt, parties);
}

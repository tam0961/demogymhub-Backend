import { Router } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { config } from '../../config';
import { audit } from '../../lib/audit';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { authenticate, authorize } from '../../middlewares/auth';
import { deliver, type MailFile } from '../pt/booking-mail';
import { contractPdf } from '../contracts/pdf';

export const MAIL_EVENTS = ['new_contract', 'ticket_freeze', 'ticket_transfer', 'ticket_upgrade'] as const;
export type MailEvent = (typeof MAIL_EVENTS)[number];
export interface EventMailCfg { enabled: boolean; subject: string; intro: string; footer: string; attach: boolean }

const KEY = 'event_mail';
const LEGACY_KEY = 'customer_mail';

export const MAIL_DEFAULTS: Record<MailEvent, EventMailCfg> = {
  new_contract: {
    enabled: true,
    subject: 'Hợp đồng {{ma_hop_dong}} - TH Gym',
    intro: 'Chào {{ten_hoi_vien}},\n\nTH Gym gửi bạn hợp đồng {{ma_hop_dong}} ({{goi_tap}}), hiệu lực từ {{ngay_bat_dau}} đến {{ngay_het_han}}.',
    footer: 'Cảm ơn bạn đã tin tưởng TH Gym.',
    attach: true,
  },
  ticket_freeze: {
    enabled: true,
    subject: 'Phiếu bảo lưu {{ma_hop_dong}} - TH Gym',
    intro: 'Chào {{ten_hoi_vien}},\n\nTH Gym gửi bạn phiếu bảo lưu hợp đồng {{ma_hop_dong}}, bảo lưu đến ngày {{bao_luu_den}}. File phiếu đã ký được đính kèm trong email này.',
    footer: 'Hẹn gặp bạn tại TH Gym.',
    attach: true,
  },
  ticket_transfer: {
    enabled: true,
    subject: 'Phiếu chuyển nhượng {{ma_hop_dong}} - TH Gym',
    intro: 'Chào {{ten_hoi_vien}},\n\nTH Gym gửi bạn phiếu chuyển nhượng hợp đồng {{ma_hop_dong}} cho {{nguoi_nhan}}. File phiếu đã ký được đính kèm trong email này.',
    footer: 'Hẹn gặp bạn tại TH Gym.',
    attach: true,
  },
  ticket_upgrade: {
    enabled: true,
    subject: 'Phiếu nâng cấp {{ma_hop_dong}} - TH Gym',
    intro: 'Chào {{ten_hoi_vien}},\n\nTH Gym gửi bạn phiếu nâng cấp gói tập của hợp đồng {{ma_hop_dong}}. File phiếu đã ký được đính kèm trong email này.',
    footer: 'Hẹn gặp bạn tại TH Gym.',
    attach: true,
  },
};

const cfgSchema = z.object({
  enabled: z.boolean(),
  subject: z.string().trim().min(1).max(150),
  intro: z.string().trim().min(1).max(2000),
  footer: z.string().trim().max(1000),
  attach: z.boolean(),
});
const eventKey = (v: unknown) => z.enum(MAIL_EVENTS).parse(v);

async function stored(key: string): Promise<Record<string, unknown>> {
  const row = await prisma.setting.findUnique({ where: { key } });
  return row?.value && typeof row.value === 'object' && !Array.isArray(row.value) ? (row.value as Record<string, unknown>) : {};
}

export async function getEventMails(): Promise<Record<MailEvent, EventMailCfg>> {
  const [saved, legacy] = await Promise.all([stored(KEY), stored(LEGACY_KEY)]);
  const out = {} as Record<MailEvent, EventMailCfg>;
  for (const k of MAIL_EVENTS) {
    const old = k.startsWith('ticket_') && !saved[k] && Object.keys(legacy).length ? { enabled: legacy.auto_send } : {};
    const p = cfgSchema.safeParse({ ...MAIL_DEFAULTS[k], ...old, ...((saved[k] as object | undefined) ?? {}) });
    out[k] = p.success ? p.data : { ...MAIL_DEFAULTS[k] };
  }
  return out;
}
export const getEventMail = async (k: MailEvent) => (await getEventMails())[k];

export const fillMail = (tpl: string, v: Record<string, string>) => tpl.replace(/\{\{(\w+)\}\}/g, (m, k: string) => v[k] ?? m);
const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export function renderEventMail(cfg: EventMailCfg, vars: Record<string, string>) {
  const paras = [...fillMail(cfg.intro, vars).split(/\n\s*\n/), ...(cfg.footer ? [fillMail(cfg.footer, vars)] : [])];
  const html = paras.map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
  return { subject: fillMail(cfg.subject, vars), html: `<div style="font-family:Arial,sans-serif">${html}</div>` };
}

export async function sendEventMail(a: { event: MailEvent; dedupeKey: string; to: string | null | undefined; vars: Record<string, string>; files?: MailFile[]; cc?: string }) {
  const cfg = await getEventMail(a.event);
  const to = a.to?.trim();
  if (!cfg.enabled || !to) return { status: 'skipped' as const };
  let id: string;
  try {
    id = (await prisma.eventMailLog.create({ data: { event: a.event, dedupeKey: a.dedupeKey, toEmail: to, status: 'pending' } })).id;
  } catch {
    return { status: 'skipped' as const };
  }
  const m = renderEventMail(cfg, a.vars);
  try {
    await deliver(to, m.subject, m.html, a.cc, a.files);
    await prisma.eventMailLog.update({ where: { id }, data: { status: 'sent' } });
    return { status: 'sent' as const };
  } catch (e) {
    await prisma.eventMailLog.update({ where: { id }, data: { status: 'failed', error: e instanceof Error ? e.message.slice(0, 300) : 'error' } });
    return { status: 'failed' as const };
  }
}

const fmtVN = (d: Date | null | undefined) => (d ? `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}` : '');

const CONTRACT_INCLUDE = { member: true, package: true } satisfies Prisma.ContractInclude;
const baseVars = (c: Prisma.ContractGetPayload<{ include: typeof CONTRACT_INCLUDE }>) => ({
  ten_hoi_vien: c.member.name,
  ma_hop_dong: c.code,
  goi_tap: c.packageName ?? c.package.name,
  ngay_bat_dau: fmtVN(c.startDate),
  ngay_het_han: fmtVN(c.endDate),
});

export async function mailContractActivated(contractId: string) {
  try {
    const c = await prisma.contract.findUnique({ where: { id: contractId }, include: CONTRACT_INCLUDE });
    if (!c || c.status !== 'active' || c.bundleOfId) return;
    const cfg = await getEventMail('new_contract');
    if (!cfg.enabled || !c.member.email?.trim()) return;
    if (await prisma.eventMailLog.findFirst({ where: { dedupeKey: `signed_contract:${c.id}`, status: 'sent' }, select: { id: true } })) return;
    let files: MailFile[] | undefined;
    if (cfg.attach) {
      const f = await prisma.contractFile.findUnique({ where: { contractId: c.id }, select: { data: true } });
      const buf = f ? Buffer.from(f.data) : await contractPdf({ ...c, branch: await prisma.branch.findUnique({ where: { id: c.branchId } }) });
      files = [{ filename: `${c.code}.pdf`, content: buf.toString('base64') }];
    }
    await sendEventMail({ event: 'new_contract', dedupeKey: `new_contract:${c.id}`, to: c.member.email, vars: baseVars(c), files });
  } catch (e) {
    logger.error({ err: e }, 'mailContractActivated failed');
  }
}

export async function mailSignedContract(headId: string, files: MailFile[]) {
  const c = await prisma.contract.findUnique({ where: { id: headId }, include: CONTRACT_INCLUDE });
  if (!c?.member.email?.trim() || !files.length) return;
  const activated = await prisma.eventMailLog.findFirst({ where: { dedupeKey: `new_contract:${c.id}`, status: 'sent' }, select: { id: true } });
  if (activated) return;
  const cfg = await getEventMail('new_contract');
  await sendEventMail({ event: 'new_contract', dedupeKey: `signed_contract:${c.id}`, to: c.member.email, vars: baseVars(c), files: cfg.attach ? files : undefined, cc: config.BOOKING_ADMIN_EMAIL || undefined });
}

export const eventMailRouter = Router();
eventMailRouter.use(authenticate);

eventMailRouter.get('/', authorize('contracts.read'), async (_req, res) => {
  res.json({ data: await getEventMails() });
});

eventMailRouter.put('/:key', authorize('system.manage_settings'), async (req, res) => {
  const key = eventKey(req.params.key);
  const body = cfgSchema.parse(req.body);
  const next = { ...(await stored(KEY)), [key]: body } as Prisma.InputJsonObject;
  await prisma.setting.upsert({ where: { key: KEY }, create: { key: KEY, value: next }, update: { value: next } });
  await audit(req.auth!.userId, 'event_mail.updated', { event: key, enabled: body.enabled }, req.ip);
  res.json({ data: body });
});

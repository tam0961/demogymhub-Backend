import { Router } from 'express';
import { z } from 'zod';
import { audit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { authenticate, authorize } from '../../middlewares/auth';

const KEY = 'customer_mail';

export const CUSTOMER_MAIL_DEFAULTS = {
  auto_send: true,
  subject: '{{loai_phieu}} {{ma_hop_dong}} - TH Gym',
  intro: 'Chào {{ten_hoi_vien}},\n\nTH Gym gửi bạn {{loai_phieu_thuong}} đã ký, được đính kèm trong email này.',
  footer: 'Hẹn gặp bạn tại TH Gym.',
};
export type CustomerMailCfg = typeof CUSTOMER_MAIL_DEFAULTS;

const schema = z.object({
  auto_send: z.boolean(),
  subject: z.string().trim().min(1).max(150),
  intro: z.string().trim().min(1).max(2000),
  footer: z.string().trim().max(1000),
});

export async function getCustomerMail(): Promise<CustomerMailCfg> {
  const row = await prisma.setting.findUnique({ where: { key: KEY } });
  const p = schema.safeParse({ ...CUSTOMER_MAIL_DEFAULTS, ...(row?.value as object | undefined) });
  return p.success ? p.data : { ...CUSTOMER_MAIL_DEFAULTS };
}

export const fillMail = (tpl: string, v: Record<string, string>) => tpl.replace(/\{\{(\w+)\}\}/g, (m, k: string) => v[k] ?? m);

export const customerMailRouter = Router();
customerMailRouter.use(authenticate);

customerMailRouter.get('/', authorize('contracts.read'), async (_req, res) => {
  res.json({ data: await getCustomerMail() });
});

customerMailRouter.put('/', authorize('system.manage_settings'), async (req, res) => {
  const value = schema.parse(req.body);
  await prisma.setting.upsert({ where: { key: KEY }, create: { key: KEY, value }, update: { value } });
  await audit(req.auth!.userId, 'customer_mail.updated', { auto_send: value.auto_send }, req.ip);
  res.json({ data: value });
});

import { Router } from 'express';
import { z } from 'zod';
import { audit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { authenticate, authorize } from '../../middlewares/auth';
import { saveTemplateToDrive } from './drive';
import { CONTRACT_MEMBER_HTML, CONTRACT_PT_GROUP_HTML, CONTRACT_PT_HTML, FREEZE_FORM_HTML, TRANSFER_FORM_HTML, UPGRADE_FORM_HTML } from './contract-defaults';

const KEY = 'print_templates';
export const TEMPLATE_KEYS = ['contract_member', 'contract_pt', 'contract_pt_group', 'contract_deposit', 'freeze_form', 'transfer_form', 'upgrade_form', 'receipt'] as const;
export type TemplateKey = (typeof TEMPLATE_KEYS)[number];
type Tpl = { title: string; body: string };

const HEAD = 'TH GYM & FITNESS - {{chi_nhanh}}';
const PARTIES = 'Hội viên: {{ten_hoi_vien}} (Mã: {{ma_hoi_vien}}) - SĐT: {{sdt}}';
const MONEY = 'Tổng giá trị: {{tong_tien}}\nĐã thanh toán: {{da_thanh_toan}}\nCòn thiếu: {{con_thieu}}';
const SIGN = 'Hội viên ký tên                                   Nhân viên tư vấn: {{nhan_vien_sale}}';

export const DEFAULTS: Record<TemplateKey, Tpl> = {
  contract_member: { title: 'HỢP ĐỒNG HỘI VIÊN', body: CONTRACT_MEMBER_HTML },
  contract_pt: { title: 'HỢP ĐỒNG HUẤN LUYỆN VIÊN CÁ NHÂN', body: CONTRACT_PT_HTML },
  contract_pt_group: { title: 'HỢP ĐỒNG HUẤN LUYỆN NHÓM', body: CONTRACT_PT_GROUP_HTML },
  contract_deposit: {
    title: 'HỢP ĐỒNG ĐẶT CỌC',
    body: `${HEAD}\n\nSố hợp đồng: {{ma_hop_dong}}      Ngày lập: {{ngay_in}}\n${PARTIES}\n\nGói đăng ký: {{goi_tap}}\nSố tiền đã cọc: {{da_thanh_toan}} / {{tong_tien}} (còn thiếu {{con_thieu}})\n\nĐiều khoản:\n1. Đây là hợp đồng đặt cọc, hội viên chưa được vào tập cho đến khi thanh toán đủ phần giá trị quy định.\n2. Khi thanh toán đủ, hợp đồng chuyển thành hợp đồng gói tập và hội viên ký lại.\n3. Tiền cọc không hoàn lại nếu hội viên không tiếp tục đăng ký.\n\n${SIGN}`,
  },
  freeze_form: { title: 'HÓA ĐƠN BẢO LƯU', body: FREEZE_FORM_HTML },
  receipt: {
    title: 'PHIẾU THU',
    body: `${HEAD}

Mã phiếu thu: {{ma_phieu_thu}}      Ngày thu: {{ngay_thu}}
Hội viên: {{ten_hoi_vien}} (Mã: {{ma_hoi_vien}}) - SĐT: {{sdt}}

Hợp đồng: {{ma_hop_dong}} - {{goi_tap}}
Số tiền thu: {{so_tien}}
Hình thức: {{hinh_thuc}}
Còn thiếu sau phiếu này: {{con_thieu}}

Nhân viên thu: {{nhan_vien_thu}}\n\nNgười nộp tiền ký tên`,
  },
  transfer_form: { title: 'PHIẾU CHUYỂN NHƯỢNG HỢP ĐỒNG', body: TRANSFER_FORM_HTML },
  upgrade_form: { title: 'PHIẾU NÂNG CẤP GÓI TẬP', body: UPGRADE_FORM_HTML },
};

const tplSchema = z.object({ title: z.string().trim().min(1).max(200), body: z.string().max(1400000) });
const stored = z.record(z.string(), tplSchema);

async function getStored(): Promise<Record<string, Tpl>> {
  const row = await prisma.setting.findUnique({ where: { key: KEY } });
  const p = stored.safeParse(row?.value);
  return p.success ? p.data : {};
}
const HIST_KEY = 'print_templates_history';
const MAX_VERSIONS = 10;
type Version = Tpl & { saved_at: string; by: string };
const histSchema = z.record(z.string(), z.array(z.object({ title: z.string(), body: z.string(), saved_at: z.string(), by: z.string() })));
async function getHistory(): Promise<Record<string, Version[]>> {
  const row = await prisma.setting.findUnique({ where: { key: HIST_KEY } });
  const p = histSchema.safeParse(row?.value);
  return p.success ? p.data : {};
}
const saveHistory = (value: Record<string, Version[]>) => prisma.setting.upsert({ where: { key: HIST_KEY }, create: { key: HIST_KEY, value }, update: { value } });
const save = (value: Record<string, Tpl>) => prisma.setting.upsert({ where: { key: KEY }, create: { key: KEY, value }, update: { value } });
const keyOf = (v: unknown) => z.enum(TEMPLATE_KEYS).parse(v);

export const printRouter = Router();
printRouter.use(authenticate);

printRouter.get('/', authorize('contracts.read'), async (_req, res) => {
  const s = await getStored();
  res.json({ data: TEMPLATE_KEYS.map((k) => ({ key: k, ...(s[k] ?? DEFAULTS[k]), is_default: !s[k] })) });
});

printRouter.put('/:key', authorize('system.manage_settings'), async (req, res) => {
  const key = keyOf(req.params.key);
  const b = tplSchema.parse(req.body);
  await save({ ...(await getStored()), [key]: b });
  const savedAt = new Date();
  const hist = await getHistory();
  hist[key] = [{ title: b.title, body: b.body, saved_at: savedAt.toISOString(), by: req.auth!.userId }, ...(hist[key] ?? [])].slice(0, MAX_VERSIONS);
  await saveHistory(hist);
  await audit(req.auth!.userId, 'print_template.updated', { key }, req.ip);
  const drive = await saveTemplateToDrive(`Mẫu ${b.title.replace(/[\/:*?"<>|]+/g, ' ').trim()}.html`, b.body);
  res.json({ data: { key, ...b, is_default: false, drive } });
});

printRouter.get('/:key/versions', authorize('contracts.read'), async (req, res) => {
  const key = keyOf(req.params.key);
  res.json({ data: ((await getHistory())[key] ?? []).map((v, i) => ({ index: i, title: v.title, saved_at: v.saved_at, size: v.body.length })) });
});

printRouter.get('/:key/versions/:index', authorize('contracts.read'), async (req, res) => {
  const key = keyOf(req.params.key);
  const v = ((await getHistory())[key] ?? [])[Number(req.params.index)];
  if (!v) return void res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Version not found' } });
  res.json({ data: { title: v.title, body: v.body, saved_at: v.saved_at } });
});

printRouter.delete('/:key', authorize('system.manage_settings'), async (req, res) => {
  const key = keyOf(req.params.key);
  const { [key]: _drop, ...rest } = await getStored();
  await save(rest);
  await audit(req.auth!.userId, 'print_template.reset', { key }, req.ip);
  res.json({ data: { key, ...DEFAULTS[key], is_default: true } });
});

export async function getTemplate(key: TemplateKey): Promise<Tpl> {
  return (await getStored())[key] ?? DEFAULTS[key];
}

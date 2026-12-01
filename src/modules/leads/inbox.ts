import crypto from 'crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { notifyLead } from '../../lib/push';
import { HttpError } from '../../lib/errors';
import { prisma } from '../../lib/prisma';
import { hit } from '../../lib/redis';

const KEYS = 'leads.inbox_keys';
const KEY_RE = /^[A-Za-z0-9]{32,64}$/;

export interface InboxKey {
  id: string;
  hash: string;
  branch_id: string;
  label: string;
  created_at: string;
  last_at: string | null;
}

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
export const newInboxKey = () => crypto.randomBytes(24).toString('hex');

export async function getInboxKeys(): Promise<InboxKey[]> {
  const row = await prisma.setting.findUnique({ where: { key: KEYS } });
  return Array.isArray(row?.value) ? (row!.value as unknown as InboxKey[]) : [];
}
export async function saveInboxKeys(list: InboxKey[]) {
  const value = list as unknown as Prisma.InputJsonValue;
  await prisma.setting.upsert({ where: { key: KEYS }, create: { key: KEYS, value }, update: { value } });
}
export async function createInboxKey(branchId: string, label: string) {
  const key = newInboxKey();
  const list = await getInboxKeys();
  const item: InboxKey = { id: crypto.randomUUID(), hash: sha(key), branch_id: branchId, label: label.slice(0, 60), created_at: new Date().toISOString(), last_at: null };
  await saveInboxKeys([...list, item].slice(-10));
  return { key, item };
}

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
const COL = {
  name: /(^|\s)(ten|ho ten|ho va ten|name|khach hang)(\s|$)/,
  phone: /(sdt|so dien thoai|dien thoai|phone|zalo|mobile)/,
  email: /(email|mail)/,
  source: /(nguon|source|chien dich|campaign)/,
  interest: /(goi quan tam|quan tam|goi tap|goi|dich vu|interest|package)/,
  note: /(ghi chu|note|nhu cau|loi nhan|noi dung)/,
  pt: /(nguoi phu trach|pt phu trach)/,
  resp: /^phan hoi/,
};

/** Sheet columns -> lead fields. Columns not recognised are appended to the note. */
export function mapLeadFields(fields: Record<string, string>) {
  const out = { name: '', phone: '', email: '', source: '', interest: '', pt: '', resp: '', note: [] as string[] };
  for (const [k, v] of Object.entries(fields)) {
    const val = String(v ?? '').trim();
    if (!val) continue;
    const c = fold(k);
    if (!out.pt && COL.pt.test(c)) out.pt = val;
    else if (!out.resp && COL.resp.test(c)) out.resp = val;
    else if (!out.phone && COL.phone.test(c)) out.phone = val;
    else if (!out.email && COL.email.test(c)) out.email = val;
    else if (!out.name && COL.name.test(c)) out.name = val;
    else if (!out.source && COL.source.test(c)) out.source = val;
    else if (!out.interest && COL.interest.test(c)) out.interest = val;
    else if (COL.note.test(c)) out.note.push(val);
    else out.note.push(`${k}: ${val}`);
  }
  return out;
}

export const PT_ROTATION = ['Trang', 'Thịnh', 'Trang', 'A Khánh'] as const;
const RR_KEY = 'leads.pt_rr';

export const wantsContact = (text: string) => /toi muon pt|can pt tu van: co/.test(fold(text));

/** Next PT in the fixed rotation Trang, Thịnh, Trang, A Khánh, then again from Trang. */
async function nextPt(): Promise<string | null> {
  try {
    return await prisma.$transaction(
      async (tx) => {
        const row = await tx.setting.findUnique({ where: { key: RR_KEY } });
        const n = Number((row?.value as { n?: number } | null)?.n ?? 0);
        const value = { n: n + 1 } as unknown as Prisma.InputJsonValue;
        await tx.setting.upsert({ where: { key: RR_KEY }, create: { key: RR_KEY, value }, update: { value } });
        return PT_ROTATION[n % PT_ROTATION.length];
      },
      { isolationLevel: 'Serializable' },
    );
  } catch {
    return null;
  }
}

const ptKey = (name: string) => fold(name).replace(/^a\s+/, '');

async function trainerId(ptName: string | null): Promise<string | null> {
  if (!ptName) return null;
  const k = ptKey(ptName);
  const list = await prisma.user.findMany({ where: { status: 'active', userRoles: { some: { role: { key: 'trainer' } } } }, select: { id: true, name: true } });
  return list.find((u) => fold(u.name).endsWith(k))?.id ?? null;
}

const normPhone = (p: string) => {
  const d = p.replace(/\D/g, '');
  return d.startsWith('84') && d.length === 11 ? `0${d.slice(2)}` : d;
};

async function auth(key: string): Promise<{ item: InboxKey; list: InboxKey[] }> {
  if (!KEY_RE.test(key)) throw new HttpError(403, 'KEY_INVALID', 'Invalid key');
  const h = sha(key);
  const list = await getInboxKeys();
  const item = list.find((k) => k.hash === h);
  if (!item) throw new HttpError(403, 'KEY_INVALID', 'Invalid key');
  return { item, list };
}

export const leadsInboxRouter = Router();

leadsInboxRouter.use(async (req, _res, next) => {
  if (req.method !== 'POST' || (req.path !== '/in' && req.path !== '/signed')) return next();
  const { count } = await hit(`leadin:rl:${req.ip}`, 60);
  if (count > 120) return next(new HttpError(429, 'RATE_LIMITED', 'Too many requests'));
  next();
});

const inSchema = z.object({ ext: z.string().trim().min(1).max(200), fields: z.record(z.string(), z.unknown()) });

/** Google Sheet pushes one row. The key decides the branch; ext keeps a row from being added twice. */
leadsInboxRouter.post('/in', async (req, res) => {
  const { item, list } = await auth(String(req.query.key ?? ''));
  const b = inSchema.parse(req.body);
  const clean: Record<string, string> = {};
  let n = 0;
  for (const [k, v] of Object.entries(b.fields)) {
    if (n++ >= 40) break;
    clean[k.slice(0, 80)] = String(v ?? '').slice(0, 500);
  }
  const f = mapLeadFields(clean);
  const phone = normPhone(f.phone);
  if (!/^\d{9,15}$/.test(phone)) throw new HttpError(422, 'PHONE_REQUIRED', 'The row has no valid phone number');
  const ext = `${item.id}:${b.ext}`;
  const old = await prisma.lead.findUnique({ where: { ext }, select: { id: true, ptName: true } });
  if (old) {
    const pt = f.pt.slice(0, 100);
    await prisma.lead.update({
      where: { id: old.id },
      data: { ...(pt && pt !== old.ptName && { ptName: pt, assignedTo: await trainerId(pt) }), ...(f.resp && { callResponse: f.resp.slice(0, 100) }), ...(f.interest && { interest: f.interest.slice(0, 100) }) },
    });
    return res.json({ ok: true, id: old.id, updated: true });
  }
  const ptName = f.pt ? f.pt.slice(0, 100) : wantsContact([...f.note, f.interest, ...Object.entries(clean).map(([k, v]) => `${k}: ${v}`)].join(' | ')) ? await nextPt() : null;
  const lead = await prisma.lead.create({
    data: { ptName, assignedTo: await trainerId(ptName), name: (f.name || phone).slice(0, 100), phone, email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email) ? f.email.toLowerCase() : null, source: (f.source || 'Google Sheet').slice(0, 100), interest: f.interest ? f.interest.slice(0, 100) : null, callResponse: f.resp ? f.resp.slice(0, 100) : null, note: f.note.join(' | ').slice(0, 1000) || null, branchId: item.branch_id, ext },
  });
  notifyLead(lead.assignedTo, lead);
  item.last_at = new Date().toISOString();
  await saveInboxKeys(list);
  res.json({ ok: true, id: lead.id });
});

const signedSchema = z.object({ rows: z.array(z.object({ phone: z.string().max(30), date: z.string().max(10).optional() })).max(300) });
const dayNum = (s: string) => Date.parse(`${s}T00:00:00Z`) / 864e5;

/** Which of these phones already have a signed contract: the member by phone, contract not cancelled, signed on or after the lead date and within 120 days. */
leadsInboxRouter.post('/signed', async (req, res) => {
  await auth(String(req.query.key ?? ''));
  const b = signedSchema.parse(req.body);
  const rows = b.rows.map((r) => ({ phone: normPhone(r.phone), date: /^\d{4}-\d\d-\d\d$/.test(r.date ?? '') ? (r.date as string) : '' })).filter((r) => /^0\d{9}$/.test(r.phone));
  if (!rows.length) return res.json({ signed: {} });
  const members = await prisma.member.findMany({ where: { phone: { in: [...new Set(rows.map((r) => r.phone))] } }, select: { id: true, phone: true } });
  const byPhone = new Map(members.map((m) => [m.phone, m.id]));
  const contracts = await prisma.contract.findMany({ where: { memberId: { in: members.map((m) => m.id) }, status: { not: 'cancelled' }, signedAt: { not: null } }, select: { memberId: true, signedAt: true } });
  const out: Record<string, string> = {};
  for (const r of rows) {
    const id = byPhone.get(r.phone);
    if (!id) continue;
    const days = contracts.filter((c) => c.memberId === id).map((c) => c.signedAt!.toISOString().slice(0, 10)).filter((d) => !r.date || (d >= r.date && dayNum(d) - dayNum(r.date) <= 120)).sort();
    if (days[0]) out[r.phone] = days[0];
  }
  res.json({ signed: out });
});

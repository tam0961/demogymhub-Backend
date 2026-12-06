import { Router, type Request } from 'express';
import { z } from 'zod';
import type { InbodyRecord } from '@prisma/client';
import { audit } from '../../lib/audit';
import { DATE_RE, dateOnly, todayVN } from '../../lib/dates';
import { forbidden, notFound } from '../../lib/errors';
import { prisma } from '../../lib/prisma';
import { authenticate, authorize } from '../../middlewares/auth';
import { branchAllowed } from '../rbac/service';
import { normalizePhone } from '../pt/sheet-import';

export const inbodyRouter = Router();
inbodyRouter.use(authenticate);

const uuid = z.string().uuid();
const num = (min: number, max: number) => z.number().min(min).max(max);

const createSchema = z.object({
  measured_on: z.string().regex(DATE_RE).refine((s) => !Number.isNaN(Date.parse(s)), 'invalid date').refine((s) => s <= todayVN(), 'future date').optional(),
  weight: num(20, 300),
  height: num(100, 250),
  body_fat: num(1, 70),
  muscle: num(5, 150),
  source: z.string().trim().min(1).max(30).default('manual'),
  note: z.string().trim().max(500).nullish(),
});

export const toApi = (r: InbodyRecord, byName: string | null) => ({
  id: r.id,
  member_id: r.memberId,
  measured_on: r.measuredOn.toISOString().slice(0, 10),
  measured_at: r.measuredAt ? r.measuredAt.toISOString() : null,
  weight: Number(r.weight),
  height: Number(r.height),
  body_fat: Number(r.bodyFat),
  muscle: Number(r.muscle),
  source: r.source,
  note: r.note,
  created_by: r.createdBy,
  created_by_name: byName,
  created_at: r.createdAt,
});

async function scopedMember(req: Request, id: string) {
  const m = await prisma.member.findUnique({ where: { id }, select: { id: true, branchId: true } });
  if (!m || !branchAllowed(req.access!, m.branchId)) throw notFound('Member not found');
  return m;
}

const names = async (ids: (string | null)[]) => {
  const list = [...new Set(ids.filter((x): x is string => !!x))];
  const users = list.length ? await prisma.user.findMany({ where: { id: { in: list } }, select: { id: true, name: true } }) : [];
  return new Map(users.map((u) => [u.id, u.name]));
};

const importSchema = z.object({
  rows: z.array(z.object({
    phone: z.string().min(6).max(30),
    birth_year: z.number().int().min(1900).max(2100).optional(),
    measured_on: z.string().regex(DATE_RE),
    measured_at: z.string().datetime({ offset: true }).optional(),
    weight: num(20, 300),
    height: num(100, 250),
    body_fat: num(1, 70),
    muscle: num(5, 150),
  })).min(1).max(500),
});

inbodyRouter.post('/inbody/import', authorize('inbody.create'), async (req, res) => {
  const { rows } = importSchema.parse(req.body);
  const userId = req.auth!.userId;
  const today = todayVN();
  let imported = 0;
  let duplicate = 0;
  let birthFilled = 0;
  const unmatched = new Set<string>();
  const cache = new Map<string, { id: string; branchId: string; dob: Date | null } | null>();
  for (const r of rows) {
    const phone = normalizePhone(r.phone);
    if (!cache.has(phone)) {
      const m = await prisma.member.findUnique({ where: { phone }, select: { id: true, branchId: true, dob: true } });
      cache.set(phone, m && branchAllowed(req.access!, m.branchId) ? m : null);
    }
    const m = cache.get(phone);
    if (!m) { unmatched.add(phone); continue; }
    if (r.birth_year && m.dob && m.dob.getUTCFullYear() !== r.birth_year) { unmatched.add(`${phone} (năm sinh ${r.birth_year} khác hồ sơ ${m.dob.getUTCFullYear()})`); continue; }
    if (r.birth_year && !m.dob) {
      await prisma.member.update({ where: { id: m.id }, data: { dob: dateOnly(`${r.birth_year}-01-01`) } });
      m.dob = dateOnly(`${r.birth_year}-01-01`);
      birthFilled++;
    }
    const day = r.measured_on > today ? today : r.measured_on;
    const at = r.measured_at ? new Date(r.measured_at) : null;
    const exists = await prisma.inbodyRecord.findFirst({ where: at ? { memberId: m.id, source: 'inbody', measuredAt: at } : { memberId: m.id, measuredOn: dateOnly(day), source: 'inbody', weight: r.weight, bodyFat: r.body_fat, muscle: r.muscle }, select: { id: true } });
    if (exists) { duplicate++; continue; }
    await prisma.inbodyRecord.create({ data: { memberId: m.id, measuredOn: dateOnly(day), measuredAt: at, weight: r.weight, height: r.height, bodyFat: r.body_fat, muscle: r.muscle, source: 'inbody', createdBy: userId } });
    imported++;
  }
  await audit(userId, 'inbody.imported', { imported, duplicate, birth_filled: birthFilled, unmatched: unmatched.size }, req.ip);
  res.json({ data: { imported, duplicate, birth_filled: birthFilled, unmatched: [...unmatched] } });
});

inbodyRouter.get('/:id/inbody', authorize('inbody.read'), async (req, res) => {
  const m = await scopedMember(req, uuid.parse(req.params.id));
  const rows = await prisma.inbodyRecord.findMany({ where: { memberId: m.id }, orderBy: [{ measuredOn: 'desc' }, { createdAt: 'desc' }] });
  const n = await names(rows.map((r) => r.createdBy));
  res.json({ data: rows.map((r) => toApi(r, r.createdBy ? (n.get(r.createdBy) ?? null) : null)), meta: { total: rows.length } });
});

inbodyRouter.post('/:id/inbody', authorize('inbody.create'), async (req, res) => {
  const m = await scopedMember(req, uuid.parse(req.params.id));
  const b = createSchema.parse(req.body);
  const userId = req.auth!.userId;
  const r = await prisma.inbodyRecord.create({
    data: {
      memberId: m.id,
      measuredOn: dateOnly(b.measured_on ?? todayVN()),
      weight: b.weight,
      height: b.height,
      bodyFat: b.body_fat,
      muscle: b.muscle,
      source: b.source,
      note: b.note ?? null,
      createdBy: userId,
    },
  });
  await audit(userId, 'inbody.created', { inbody_id: r.id, member_id: m.id, weight: b.weight, body_fat: b.body_fat, muscle: b.muscle }, req.ip, r.id);
  res.status(201).json({ data: toApi(r, (await names([userId])).get(userId) ?? null) });
});

inbodyRouter.delete('/:id/inbody/:recordId', authorize('inbody.create'), async (req, res) => {
  const m = await scopedMember(req, uuid.parse(req.params.id));
  const rid = uuid.parse(req.params.recordId);
  const r = await prisma.inbodyRecord.findUnique({ where: { id: rid } });
  if (!r || r.memberId !== m.id) throw notFound('Record not found');
  const userId = req.auth!.userId;
  if (r.createdBy !== userId && !req.access!.permissions.includes('inbody.delete')) throw forbidden('Chỉ người tạo hoặc người có quyền xóa mới được xóa bản ghi');
  await prisma.inbodyRecord.delete({ where: { id: rid } });
  await audit(userId, 'inbody.deleted', { inbody_id: rid, member_id: m.id }, req.ip, rid);
  res.status(204).end();
});

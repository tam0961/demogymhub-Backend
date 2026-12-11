import { Router, type Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { audit } from '../../lib/audit';
import { DATE_RE, dateOnly, dayRange, todayVN, vnDayOf } from '../../lib/dates';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { authorize } from '../../middlewares/auth';
import { addEvent, lockContract, ptEligibility, ptUsable, type Tx } from '../contracts/service';
import { branchFilter, writeBranch } from '../rbac/scope';
import { branchAllowed } from '../rbac/service';
import { assertTrainer, lockKey, ownOnly } from './shared';
import { enqueueSheetWrites } from '../sheetsync/write';
import { sendCancelMail, syncCalendar } from './booking-mail';

export const classesRouter = Router();

const LIVE = ['booked', 'attended', 'absent'] as const;

const LOCK_OVERRIDE_ROLES = ['super_admin', 'owner', 'branch_manager'];

export function lockAt(startAt: Date) {
  const prevDay = new Date(new Date(`${vnDayOf(startAt)}T00:00:00+07:00`).getTime() - 86400000);
  return new Date(prevDay.getTime() + 21 * 3600000);
}

function assertOpen(req: Request, startAt: Date) {
  if (new Date() < lockAt(startAt)) return;
  if (req.access!.roles.some((r) => LOCK_OVERRIDE_ROLES.includes(r))) return;
  throw conflict('CLASS_LOCKED', 'Registration is locked from 21:00 the day before the class');
}

const classInclude = {
  trainer: { select: { id: true, name: true } },
  registrations: { where: { status: { in: [...LIVE] } }, select: { id: true } },
} satisfies Prisma.GroupClassInclude;

type ClassRow = Prisma.GroupClassGetPayload<{ include: typeof classInclude }>;

const classToApi = (c: ClassRow) => ({
  id: c.id,
  branch_id: c.branchId,
  title: c.title,
  muscle_group: c.muscleGroup,
  trainer: c.trainer,
  start_at: c.startAt.toISOString(),
  end_at: c.endAt.toISOString(),
  capacity: c.capacity,
  registered: c.registrations.length,
  locked: c.locked,
  status: c.status,
  completed_at: c.completedAt?.toISOString() ?? null,
});

const regInclude = {
  class: { select: { id: true, title: true, muscleGroup: true, startAt: true, endAt: true, status: true, trainer: { select: { id: true, name: true } } } },
  contract: { select: { code: true, sessionsLeft: true } },
} satisfies Prisma.GroupRegistrationInclude;

type RegRow = Prisma.GroupRegistrationGetPayload<{ include: typeof regInclude }>;

const regToApi = (r: RegRow) => ({
  id: r.id,
  member_id: r.memberId,
  name: r.name,
  phone: r.phone,
  email: r.email,
  status: r.status,
  deducted: r.deducted,
  source: r.source,
  contract_code: r.contract?.code ?? null,
  sessions_left: r.contract?.sessionsLeft ?? null,
  created_at: r.createdAt.toISOString(),
  class: {
    id: r.class.id,
    title: r.class.title,
    muscle_group: r.class.muscleGroup,
    start_at: r.class.startAt.toISOString(),
    end_at: r.class.endAt.toISOString(),
    status: r.class.status,
    trainer: r.class.trainer,
  },
});

const date = z.string().regex(DATE_RE);
const rangeSchema = z.object({
  from: date.optional(),
  to: date.optional(),
  branch_id: z.string().uuid().optional(),
  trainer_id: z.string().uuid().optional(),
  status: z.string().optional(),
});

const rangeFilter = (q: { from?: string; to?: string }) =>
  q.from || q.to ? { gte: q.from ? dayRange(q.from).gte : undefined, lt: q.to ? dayRange(q.to).lt : undefined } : undefined;

classesRouter.get('/', authorize('pt_sessions.read'), async (req, res) => {
  const q = rangeSchema.parse(req.query);
  const where: Prisma.GroupClassWhereInput = { ...branchFilter(req, q.branch_id), startAt: rangeFilter(q) };
  where.trainerId = ownOnly(req) ? req.auth!.userId : q.trainer_id;
  const rows = await prisma.groupClass.findMany({ where, include: classInclude, orderBy: { startAt: 'asc' }, take: 500 });
  res.json({ data: rows.map(classToApi) });
});

classesRouter.get('/registrations', authorize('pt_sessions.read'), async (req, res) => {
  const q = rangeSchema.parse(req.query);
  const classWhere: Prisma.GroupClassWhereInput = { ...branchFilter(req, q.branch_id), startAt: rangeFilter(q) };
  const where: Prisma.GroupRegistrationWhereInput = { class: classWhere };
  if (ownOnly(req)) classWhere.trainerId = req.auth!.userId;
  if (q.status && ['booked', 'attended', 'absent', 'cancelled', 'waitlist'].includes(q.status)) where.status = q.status as 'booked';
  const rows = await prisma.groupRegistration.findMany({ where, include: regInclude, orderBy: [{ class: { startAt: 'asc' } }, { createdAt: 'asc' }], take: 1000 });
  const cancels = await prisma.groupRegistration.groupBy({ by: ['memberId'], where: { status: 'cancelled', memberId: { in: [...new Set(rows.map((r) => r.memberId))] } }, _count: { _all: true } });
  const byMember = new Map(cancels.map((c) => [c.memberId, c._count._all]));
  res.json({ data: rows.map((r) => ({ ...regToApi(r), cancel_count: byMember.get(r.memberId) ?? 0 })) });
});

classesRouter.get('/stats', authorize('pt_sessions.read'), async (req, res) => {
  const q = rangeSchema.parse(req.query);
  const classWhere: Prisma.GroupClassWhereInput = { ...branchFilter(req, q.branch_id), startAt: rangeFilter(q) };
  if (ownOnly(req)) classWhere.trainerId = req.auth!.userId;
  const classes = await prisma.groupClass.findMany({
    where: classWhere,
    select: { status: true, capacity: true, trainer: { select: { id: true, name: true } }, registrations: { select: { status: true } } },
  });
  const regs = { booked: 0, attended: 0, absent: 0, cancelled: 0, waitlist: 0 };
  let seats = 0;
  let filled = 0;
  const perTrainer = new Map<string, { name: string; classes: number; attended: number }>();
  for (const c of classes) {
    for (const r of c.registrations) regs[r.status]++;
    if (c.status === 'cancelled') continue;
    const live = c.registrations.filter((r) => r.status !== 'cancelled' && r.status !== 'waitlist').length;
    seats += c.capacity;
    filled += live;
    if (c.status === 'completed' && c.trainer) {
      const t = perTrainer.get(c.trainer.id) ?? { name: c.trainer.name, classes: 0, attended: 0 };
      t.classes++;
      t.attended += c.registrations.filter((r) => r.status === 'attended').length;
      perTrainer.set(c.trainer.id, t);
    }
  }
  res.json({
    data: {
      classes: {
        total: classes.length,
        scheduled: classes.filter((c) => c.status === 'scheduled').length,
        completed: classes.filter((c) => c.status === 'completed').length,
        cancelled: classes.filter((c) => c.status === 'cancelled').length,
      },
      registrations: regs,
      fill_rate: seats ? Math.round((filled / seats) * 100) : 0,
      trainers: [...perTrainer.entries()].map(([id, t]) => ({ id, ...t })),
    },
  });
});

const createSchema = z.object({
  title: z.string().trim().min(1).max(100).default('PT nhóm'),
  muscle_group: z.string().trim().max(100).nullish(),
  trainer_id: z.string().uuid().nullish(),
  start_at: z.string().datetime({ offset: true }),
  duration_min: z.number().int().min(15).max(240).default(60),
  capacity: z.number().int().min(1).max(50).default(3),
  branch_id: z.string().uuid().optional(),
});

classesRouter.post('/', authorize('pt_sessions.create'), async (req, res) => {
  const b = createSchema.parse(req.body);
  const branchId = writeBranch(req, b.branch_id);
  if (b.trainer_id) await assertTrainer(b.trainer_id, branchId);
  const startAt = new Date(b.start_at);
  const created = await prisma.groupClass.create({
    data: {
      branchId,
      trainerId: b.trainer_id ?? null,
      title: b.title,
      muscleGroup: b.muscle_group ?? null,
      startAt,
      endAt: new Date(startAt.getTime() + b.duration_min * 60000),
      capacity: b.capacity,
      createdBy: req.auth!.userId,
    },
    include: classInclude,
  });
  await audit(req.auth!.userId, 'group_class.created', { after: classToApi(created) }, req.ip, created.id);
  res.status(201).json({ data: classToApi(created) });
});

const calLine = (c: { startAt: Date; endAt: Date; muscleGroup: string | null }) => ({ date: vnDayOf(c.startAt), start: hmVN(c.startAt), end: hmVN(c.endAt), muscle_group: c.muscleGroup });
const hmVN = (d: Date) => new Date(d.getTime() + 7 * 3600000).toISOString().slice(11, 16);

async function loadClass(req: Request) {
  const id = z.string().uuid().parse(req.params.id);
  const c = await prisma.groupClass.findUnique({ where: { id }, include: classInclude });
  if (!c || !branchAllowed(req.access!, c.branchId)) throw notFound('Class not found');
  return c;
}

async function refund(tx: Tx, reg: { id: string; contractId: string | null; deducted: boolean }, by: string | null, reason: string) {
  if (reg.deducted && reg.contractId) {
    await lockContract(tx, reg.contractId);
    await tx.contract.update({ where: { id: reg.contractId }, data: { sessionsLeft: { increment: 1 } } });
    await addEvent(tx, reg.contractId, 'group_class_refunded', by, reason, { registration_id: reg.id });
  }
  await tx.groupRegistration.update({ where: { id: reg.id }, data: { status: 'cancelled', cancelledAt: new Date(), deducted: false } });
}

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const templateSchema = z.object({
  weekday: z.number().int().min(1).max(7),
  start_time: hhmm,
  end_time: hhmm,
  capacity: z.number().int().min(1).max(50).default(3),
  muscle_group: z.string().trim().max(100).nullish(),
  branch_id: z.string().uuid().optional(),
});

const templateToApi = (t: Prisma.GroupClassTemplateGetPayload<object>) => ({
  id: t.id,
  branch_id: t.branchId,
  weekday: t.weekday,
  start_time: t.startTime,
  end_time: t.endTime,
  capacity: t.capacity,
  muscle_group: t.muscleGroup,
});

classesRouter.get('/templates', authorize('pt_sessions.read'), async (req, res) => {
  const q = rangeSchema.parse(req.query);
  const rows = await prisma.groupClassTemplate.findMany({ where: { active: true, ...branchFilter(req, q.branch_id) }, orderBy: [{ weekday: 'asc' }, { startTime: 'asc' }] });
  res.json({ data: rows.map(templateToApi) });
});

classesRouter.post('/templates', authorize('pt_sessions.create'), async (req, res) => {
  const b = templateSchema.parse(req.body);
  if (b.end_time <= b.start_time) throw badRequest('TIME_INVALID', 'end_time must be after start_time');
  const branchId = writeBranch(req, b.branch_id);
  const row = await prisma.groupClassTemplate.upsert({
    where: { branchId_weekday_startTime: { branchId, weekday: b.weekday, startTime: b.start_time } },
    update: { endTime: b.end_time, capacity: b.capacity, muscleGroup: b.muscle_group ?? null, active: true },
    create: { branchId, weekday: b.weekday, startTime: b.start_time, endTime: b.end_time, capacity: b.capacity, muscleGroup: b.muscle_group ?? null },
  });
  res.status(201).json({ data: templateToApi(row) });
});

classesRouter.delete('/templates/:id', authorize('pt_sessions.create'), async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const t = await prisma.groupClassTemplate.findUnique({ where: { id } });
  if (!t || !branchAllowed(req.access!, t.branchId)) throw notFound('Template not found');
  await prisma.groupClassTemplate.update({ where: { id }, data: { active: false } });
  res.json({ data: { id } });
});

const generateSchema = z.object({ week_start: date, branch_id: z.string().uuid().optional() });

classesRouter.post('/generate', authorize('pt_sessions.create'), async (req, res) => {
  const b = generateSchema.parse(req.body);
  const branchId = writeBranch(req, b.branch_id);
  const monday = new Date(`${b.week_start}T12:00:00+07:00`);
  if (new Date(monday.getTime() + 7 * 3600000).getUTCDay() !== 1) throw badRequest('NOT_MONDAY', 'week_start must be a Monday');
  const templates = await prisma.groupClassTemplate.findMany({ where: { branchId, active: true } });
  let created = 0;
  for (const t of templates) {
    const day = vnDayOf(new Date(monday.getTime() + (t.weekday - 1) * 86400000));
    const startAt = new Date(`${day}T${t.startTime}:00+07:00`);
    const endAt = new Date(`${day}T${t.endTime}:00+07:00`);
    const exists = await prisma.groupClass.findFirst({ where: { branchId, startAt, status: { not: 'cancelled' } }, select: { id: true } });
    if (exists) continue;
    await prisma.groupClass.create({ data: { branchId, startAt, endAt, capacity: t.capacity, muscleGroup: t.muscleGroup, createdBy: req.auth!.userId } });
    created++;
  }
  res.json({ data: { created, skipped: templates.length - created } });
});

const monthSchema = z.object({ months: z.coerce.number().int().min(1).max(24).default(6), branch_id: z.string().uuid().optional() });

classesRouter.get('/cancel-counts', authorize('pt_sessions.read'), async (req, res) => {
  const q = z.object({ branch_id: z.string().uuid().optional() }).parse(req.query);
  const rows = await prisma.groupRegistration.groupBy({ by: ['memberId'], where: { status: 'cancelled', class: { ...branchFilter(req, q.branch_id) } }, _count: { _all: true } });
  res.json({ data: Object.fromEntries(rows.map((r) => [r.memberId, r._count._all])) });
});

classesRouter.get('/report', authorize('pt_sessions.read'), async (req, res) => {
  const q = monthSchema.parse(req.query);
  const [y, m] = todayVN().split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 - (q.months - 1), 1));
  const from = new Date(`${first.toISOString().slice(0, 7)}-01T00:00:00+07:00`);
  const where: Prisma.GroupClassWhereInput = { ...branchFilter(req, q.branch_id), status: 'completed', startAt: { gte: from } };
  if (ownOnly(req)) where.trainerId = req.auth!.userId;
  const rows = await prisma.groupClass.findMany({
    where,
    select: { startAt: true, trainer: { select: { id: true, name: true } }, registrations: { where: { status: 'attended' }, select: { id: true } } },
  });
  const acc = new Map<string, { month: string; trainer: string; classes: number; attended: number }>();
  for (const c of rows) {
    const month = vnDayOf(c.startAt).slice(0, 7);
    const name = c.trainer?.name ?? 'Chưa phân công';
    const key = `${month}|${name}`;
    const cur = acc.get(key) ?? { month, trainer: name, classes: 0, attended: 0 };
    cur.classes++;
    cur.attended += c.registrations.length;
    acc.set(key, cur);
  }
  res.json({ data: [...acc.values()].sort((a, b) => (a.month === b.month ? a.trainer.localeCompare(b.trainer) : b.month.localeCompare(a.month))) });
});

const patchSchema = z.object({
  muscle_group: z.string().trim().max(100).nullish(),
  title: z.string().trim().min(1).max(100).optional(),
  capacity: z.number().int().min(1).max(50).optional(),
});

classesRouter.patch('/:id', authorize('pt_sessions.create'), async (req, res) => {
  const cls = await loadClass(req);
  const b = patchSchema.parse(req.body);
  if (b.capacity !== undefined && b.capacity < cls.registrations.length) throw conflict('CAPACITY_TOO_LOW', 'Capacity is below the number of registrations');
  const out = await prisma.groupClass.update({
    where: { id: cls.id },
    data: {
      ...(b.muscle_group !== undefined && { muscleGroup: b.muscle_group }),
      ...(b.title && { title: b.title }),
      ...(b.capacity !== undefined && { capacity: b.capacity }),
    },
    include: classInclude,
  });
  res.json({ data: classToApi(out) });
});

classesRouter.post('/:id/lock', authorize('pt_sessions.create'), async (req, res) => {
  const cls = await loadClass(req);
  const b = z.object({ locked: z.boolean() }).parse(req.body);
  if (cls.status !== 'scheduled') throw conflict('CLASS_CLOSED', 'Class is not open');
  const out = await prisma.groupClass.update({ where: { id: cls.id }, data: { locked: b.locked }, include: classInclude });
  await audit(req.auth!.userId, b.locked ? 'group_class.locked' : 'group_class.unlocked', { after: classToApi(out) }, req.ip, cls.id);
  res.json({ data: classToApi(out) });
});

async function pickGroupContract(tx: Tx, memberId: string, branchId: string, asOf?: string) {
  const today = dateOnly(asOf ?? todayVN());
  const all = await tx.contract.findMany({
    where: { memberId, branchId, status: { in: ['active', 'expired'] }, package: { OR: [{ category: 'pt_group' }, { displayGroup: 'pt_group' }] } },
  });
  const included = new Set(all.filter((c) => c.startDate && c.startDate <= today).map((c) => c.id));
  for (let grew = true; grew; ) {
    grew = false;
    for (const c of all) {
      if (included.has(c.id) || !c.startDate) continue;
      const chained = all.some((p) => included.has(p.id) && p.endDate && c.startDate!.getTime() - p.endDate.getTime() === 86400000);
      if (chained) {
        included.add(c.id);
        grew = true;
      }
    }
  }
  const candidates = all
    .filter((c) => included.has(c.id) && (c.sessionsLeft ?? 0) > 0)
    .sort((a, b) => (a.endDate?.getTime() ?? Infinity) - (b.endDate?.getTime() ?? Infinity));
  for (const c of candidates) {
    if (!ptUsable({ status: c.status, endDate: c.endDate, sessionsTotal: c.sessionsTotal, category: 'pt_group' }, today)) continue;
    await lockContract(tx, c.id);
    const fresh = await tx.contract.findUniqueOrThrow({ where: { id: c.id } });
    if ((fresh.sessionsLeft ?? 0) > 0) return c;
  }
  return null;
}

async function promoteWaitlist(tx: Tx, classId: string, by: string | null) {
  const cls = await tx.groupClass.findUniqueOrThrow({ where: { id: classId } });
  if (cls.status !== 'scheduled' || cls.startAt <= new Date()) return;
  const live = await tx.groupRegistration.count({ where: { classId, status: { in: [...LIVE] } } });
  if (live >= cls.capacity) return;
  const waiting = await tx.groupRegistration.findMany({ where: { classId, status: 'waitlist' }, orderBy: { createdAt: 'asc' } });
  for (const w of waiting) {
    const elig = await ptEligibility(w.memberId);
    if (!elig.member_package.ok) continue;
    const pick = await pickGroupContract(tx, w.memberId, cls.branchId);
    if (!pick) continue;
    await tx.contract.update({ where: { id: pick.id }, data: { sessionsLeft: { decrement: 1 } } });
    await tx.groupRegistration.update({ where: { id: w.id }, data: { status: 'booked', contractId: pick.id, deducted: true } });
    await addEvent(tx, pick.id, 'group_class_reserved', by, 'promoted from waitlist', { registration_id: w.id, class_id: classId });
    return;
  }
}

export async function registerInTx(
  tx: Tx,
  o: { classId: string; member: { id: string; name: string; phone: string; email: string | null }; createdBy: string | null; source: string; waitlist?: boolean; asOfClassDay?: boolean; lockCheck: (startAt: Date) => void },
) {
    await lockKey(tx, 'class:' + o.classId);
    const cur = await tx.groupClass.findUniqueOrThrow({ where: { id: o.classId } });
    if (cur.status !== 'scheduled') throw conflict('CLASS_CLOSED', 'Class is not open for registration');
    if (cur.startAt <= new Date()) throw conflict('CLASS_STARTED', 'Class has already started');
    if (cur.locked && o.createdBy === null) throw conflict('CLASS_LOCKED', 'Class is locked for member registration');
    o.lockCheck(cur.startAt);
    const live = await tx.groupRegistration.findMany({ where: { classId: o.classId, status: { in: [...LIVE, 'waitlist'] } }, select: { memberId: true, status: true } });
    if (live.some((r) => r.memberId === o.member.id)) throw conflict('ALREADY_REGISTERED', 'Member is already registered');
    if (live.filter((r) => r.status !== 'waitlist').length >= cur.capacity) {
      if (!o.waitlist) throw conflict('CLASS_FULL', 'Class is full');
      return tx.groupRegistration.create({
        data: { classId: o.classId, memberId: o.member.id, name: o.member.name, phone: o.member.phone, email: o.member.email, status: 'waitlist', createdBy: o.createdBy, source: o.source },
        include: regInclude,
      });
    }

    const pick = await pickGroupContract(tx, o.member.id, cur.branchId, o.asOfClassDay ? vnDayOf(cur.startAt) : undefined);
    if (!pick) throw conflict('NO_SESSIONS', 'Member has no usable PT group package with sessions left');
    await tx.contract.update({ where: { id: pick.id }, data: { sessionsLeft: { decrement: 1 } } });
    const created = await tx.groupRegistration.create({
      data: {
        classId: o.classId,
        memberId: o.member.id,
        contractId: pick.id,
        name: o.member.name,
        phone: o.member.phone,
        email: o.member.email,
        deducted: true,
        createdBy: o.createdBy,
        source: o.source,
      },
      include: regInclude,
    });
    await addEvent(tx, pick.id, 'group_class_reserved', o.createdBy, null, { registration_id: created.id, class_id: o.classId });
    return created;
}

const registerSchema = z.object({ member_id: z.string().uuid() });

classesRouter.post('/:id/registrations', authorize('pt_sessions.create'), async (req, res) => {
  const cls = await loadClass(req);
  const b = registerSchema.parse(req.body);
  const member = await prisma.member.findUnique({ where: { id: b.member_id } });
  if (!member || member.branchId !== cls.branchId) throw notFound('Member not found');
  const elig = await ptEligibility(member.id);
  if (!elig.member_package.ok) throw conflict('MEMBER_PACKAGE_EXPIRED', 'Member package is no longer valid');

  const reg = await prisma.$transaction((tx) =>
    registerInTx(tx, { classId: cls.id, member, createdBy: req.auth!.userId, source: 'manual', lockCheck: (startAt) => assertOpen(req, startAt) }),
  );
  await audit(req.auth!.userId, 'group_registration.created', { after: regToApi(reg) }, req.ip, reg.id);
  void enqueueSheetWrites([reg.id]);
  if (reg.status === 'booked') void syncCalendar('calendar_create', reg.name, [calLine(cls)]);
  res.status(201).json({ data: regToApi(reg) });
});

const CANCEL_REFUND_MS = 12 * 3600000;

async function cancelRefundable(tx: Tx, memberId: string, startAt: Date) {
  if (startAt.getTime() - Date.now() < CANCEL_REFUND_MS) return false;
  const dow = (new Date(startAt.getTime() + 7 * 3600000).getUTCDay() + 6) % 7;
  const monday = new Date(new Date(`${vnDayOf(startAt)}T00:00:00+07:00`).getTime() - dow * 86400000);
  const used = await tx.groupRegistration.count({
    where: { memberId, status: 'cancelled', deducted: false, contractId: { not: null }, class: { status: { not: 'cancelled' }, startAt: { gte: monday, lt: new Date(monday.getTime() + 7 * 86400000) } } },
  });
  return used < 1;
}

classesRouter.post('/registrations/:id/cancel', authorize('pt_sessions.cancel'), async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const found = await prisma.groupRegistration.findUnique({ where: { id }, include: { class: { select: { branchId: true, startAt: true, endAt: true, muscleGroup: true } } } });
  if (!found || !branchAllowed(req.access!, found.class.branchId)) throw notFound('Registration not found');
  let refunded = true;
  const out = await prisma.$transaction(async (tx) => {
    await lockKey(tx, 'class:' + found.classId);
    const cur = await tx.groupRegistration.findUniqueOrThrow({ where: { id } });
    if (cur.status !== 'booked' && cur.status !== 'waitlist') throw conflict('NOT_BOOKED', 'Only booked registrations can be cancelled');
    refunded = cur.status === 'waitlist' || (await cancelRefundable(tx, cur.memberId, found.class.startAt));
    if (refunded) await refund(tx, cur, req.auth!.userId, 'registration cancelled');
    else await tx.groupRegistration.update({ where: { id }, data: { status: 'cancelled', cancelledAt: new Date() } });
    if (cur.status === 'booked') await promoteWaitlist(tx, found.classId, req.auth!.userId);
    return tx.groupRegistration.findUniqueOrThrow({ where: { id }, include: regInclude });
  });
  await audit(req.auth!.userId, 'group_registration.cancelled', { after: regToApi(out) }, req.ip, id);
  if (found.status === 'booked') void syncCalendar('calendar_delete', found.name, [calLine(found.class)]);
  if (found.status === 'booked') void sendCancelMail({ name: found.name, email: found.email, memberId: found.memberId }, [calLine(found.class)]);
  res.json({ data: regToApi(out), refunded });
});

async function completeClass(id: string) {
  return prisma.$transaction(async (tx) => {
    await lockKey(tx, 'class:' + id);
    const flip = await tx.groupClass.updateMany({ where: { id, status: 'scheduled' }, data: { status: 'completed', completedAt: new Date() } });
    if (flip.count === 0) throw conflict('NOT_SCHEDULED', 'Class is not in scheduled state');
    await tx.groupRegistration.updateMany({ where: { classId: id, status: 'booked' }, data: { status: 'attended' } });
    return tx.groupClass.findUniqueOrThrow({ where: { id }, include: classInclude });
  });
}

export async function autoCompleteClasses(now = new Date()) {
  const dayStart = new Date(`${todayVN(now)}T00:00:00+07:00`);
  const rows = await prisma.groupClass.findMany({ where: { status: 'scheduled', trainerId: { not: null }, startAt: { lt: dayStart } }, select: { id: true } });
  let done = 0;
  for (const r of rows) {
    try {
      const out = await completeClass(r.id);
      await audit(null, 'group_class.auto_completed', { after: classToApi(out) }, undefined, r.id);
      done++;
    } catch (e) {
      if ((e as { code?: string }).code !== 'NOT_SCHEDULED') throw e;
    }
  }
  return done;
}

export function startClassAutoCompleteJob() {
  const run = () => autoCompleteClasses().catch((e) => logger.error({ err: e }, 'class auto-complete failed'));
  const timer = setInterval(run, 10 * 60_000);
  timer.unref();
  run();
  return () => clearInterval(timer);
}

classesRouter.post('/:id/complete', authorize('pt_sessions.complete'), async (req, res) => {
  const cls = await loadClass(req);
  if (ownOnly(req) && cls.trainer?.id !== req.auth!.userId) throw forbidden('Not your class');
  if (!cls.trainer) throw conflict('NO_TRAINER', 'Assign a trainer before completing the class');
  const admin = req.access!.roles.some((r) => LOCK_OVERRIDE_ROLES.includes(r));
  if (!admin && vnDayOf(cls.startAt) !== todayVN()) throw conflict('NOT_TODAY', 'Chỉ hoàn thành được buổi dạy trong ngày hôm đó');
  const out = await completeClass(cls.id);
  await audit(req.auth!.userId, 'group_class.completed', { after: classToApi(out) }, req.ip, cls.id);
  res.json({ data: classToApi(out) });
});

const attendanceSchema = z.object({ status: z.enum(['attended', 'absent']) });

classesRouter.post('/registrations/:id/attendance', authorize('pt_sessions.complete'), async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const b = attendanceSchema.parse(req.body);
  const found = await prisma.groupRegistration.findUnique({ where: { id }, include: { class: { select: { branchId: true, trainerId: true, status: true } } } });
  if (!found || !branchAllowed(req.access!, found.class.branchId)) throw notFound('Registration not found');
  if (!req.access!.roles.some((r) => LOCK_OVERRIDE_ROLES.includes(r))) throw forbidden('Chỉ quản lý được sửa điểm danh, mặc định khách có mặt');
  if (found.class.status === 'cancelled') throw conflict('CLASS_CANCELLED', 'Class was cancelled');
  const out = await prisma.$transaction(async (tx) => {
    await lockKey(tx, 'class:' + found.classId);
    const cur = await tx.groupRegistration.findUniqueOrThrow({ where: { id } });
    if (cur.status === 'cancelled') throw conflict('ALREADY_CANCELLED', 'Registration was cancelled');
    if (cur.status !== b.status) await tx.groupRegistration.update({ where: { id }, data: { status: b.status } });
    if (cur.contractId) await addEvent(tx, cur.contractId, b.status === 'attended' ? 'group_class_attended' : 'group_class_absent', req.auth!.userId, null, { registration_id: id });
    return tx.groupRegistration.findUniqueOrThrow({ where: { id }, include: regInclude });
  });
  await audit(req.auth!.userId, 'group_registration.' + b.status, { after: regToApi(out) }, req.ip, id);
  res.json({ data: regToApi(out) });
});

const trainerSchema = z.object({ trainer_id: z.string().uuid().nullable() });

classesRouter.post('/:id/trainer', authorize('pt_sessions.create'), async (req, res) => {
  const cls = await loadClass(req);
  const b = trainerSchema.parse(req.body);
  if (b.trainer_id) await assertTrainer(b.trainer_id, cls.branchId);
  const out = await prisma.groupClass.update({ where: { id: cls.id }, data: { trainerId: b.trainer_id }, include: classInclude });
  res.json({ data: classToApi(out) });
});

classesRouter.post('/:id/cancel', authorize('pt_sessions.cancel'), async (req, res) => {
  const cls = await loadClass(req);
  let cancelledRegs: { name: string }[] = [];
  const out = await prisma.$transaction(async (tx) => {
    await lockKey(tx, 'class:' + cls.id);
    const flip = await tx.groupClass.updateMany({ where: { id: cls.id, status: 'scheduled' }, data: { status: 'cancelled' } });
    if (flip.count === 0) throw conflict('NOT_SCHEDULED', 'Class is not in scheduled state');
    const regs = await tx.groupRegistration.findMany({ where: { classId: cls.id, status: 'booked' } });
    cancelledRegs = regs;
    for (const r of regs) await refund(tx, r, req.auth!.userId, 'class cancelled');
    await tx.groupRegistration.updateMany({ where: { classId: cls.id, status: 'waitlist' }, data: { status: 'cancelled', cancelledAt: new Date() } });
    return tx.groupClass.findUniqueOrThrow({ where: { id: cls.id }, include: classInclude });
  });
  await audit(req.auth!.userId, 'group_class.cancelled', { after: classToApi(out) }, req.ip, cls.id);
  for (const r of cancelledRegs) void syncCalendar('calendar_delete', r.name, [calLine(cls)]);
  res.json({ data: classToApi(out) });
});

const NEW_WEEK_CAPACITY = 3;
const CORE = 'Core + Cardio';
const LEG = 'Mông + Đùi + Tổng hợp';
const BACK = 'Lưng + Vai + Tay sau';
const WEEK_SCHEDULE: { weekday: number; start: string; end: string; muscle: string }[] = [
  { weekday: 1, start: '06:30', end: '07:45', muscle: CORE }, { weekday: 1, start: '20:00', end: '21:15', muscle: LEG },
  { weekday: 2, start: '06:30', end: '07:45', muscle: LEG }, { weekday: 2, start: '20:00', end: '21:15', muscle: CORE },
  { weekday: 3, start: '06:30', end: '07:45', muscle: CORE }, { weekday: 3, start: '20:00', end: '21:15', muscle: BACK },
  { weekday: 4, start: '06:30', end: '07:45', muscle: BACK }, { weekday: 4, start: '20:00', end: '21:15', muscle: LEG },
  { weekday: 5, start: '06:30', end: '07:45', muscle: LEG }, { weekday: 5, start: '20:00', end: '21:15', muscle: CORE },
  { weekday: 6, start: '06:30', end: '07:45', muscle: BACK }, { weekday: 6, start: '20:00', end: '21:15', muscle: BACK },
];

export async function rolloverWeek(now = new Date()) {
  const vn = new Date(now.getTime() + 7 * 3600000);
  const dow = vn.getUTCDay();
  if (!(dow === 0 || (dow === 6 && vn.getUTCHours() >= 1))) return 0;
  const back = (dow + 6) % 7;
  const nextMonday = new Date(Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate() - back + 7, 12));
  const branch = await prisma.branch.findUnique({ where: { code: 'q7' }, select: { id: true } });
  if (!branch) return 0;
  const pts = await prisma.user.findMany({ where: { email: { in: ['thinh@thgym.local', 'khanh@thgym.local'] } }, select: { id: true, email: true } });
  const ptId = (email: string) => pts.find((u) => u.email === email)?.id ?? null;
  const rows: Prisma.GroupClassCreateManyInput[] = [];
  for (const t of WEEK_SCHEDULE) {
    const day = vnDayOf(new Date(nextMonday.getTime() + (t.weekday - 1) * 86400000));
    const startAt = new Date(`${day}T${t.start}:00+07:00`);
    const endAt = new Date(`${day}T${t.end}:00+07:00`);
    const exists = await prisma.groupClass.findFirst({ where: { branchId: branch.id, startAt, status: { not: 'cancelled' } }, select: { id: true } });
    if (!exists) rows.push({ branchId: branch.id, startAt, endAt, capacity: NEW_WEEK_CAPACITY, muscleGroup: t.muscle, trainerId: ptId(t.weekday === 6 && t.start === '20:00' ? 'khanh@thgym.local' : 'thinh@thgym.local') });
  }
  if (!rows.length) return 0;
  const created = (await prisma.groupClass.createMany({ data: rows })).count;
  return created;
}

export function startClassRolloverJob() {
  const run = () => rolloverWeek().then((n) => { if (n) logger.info({ created: n }, 'weekly classes rolled over'); }).catch((e) => logger.error({ err: e }, 'class rollover failed'));
  const timer = setInterval(run, 10 * 60_000);
  timer.unref();
  run();
  return () => clearInterval(timer);
}

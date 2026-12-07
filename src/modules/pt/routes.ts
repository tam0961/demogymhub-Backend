import { Router, type Request } from 'express';
import { z } from 'zod';
import type { Member, Prisma, PtSession, User } from '@prisma/client';
import { audit } from '../../lib/audit';
import { DATE_RE, dateOnly, dayRange, todayVN, vnDayOf } from '../../lib/dates';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors';
import { prisma } from '../../lib/prisma';
import { authenticate, authorize } from '../../middlewares/auth';
import { addEvent, lockContract, ptEligibility, ptUsable, type Tx } from '../contracts/service';
import { branchFilter, writeBranch } from '../rbac/scope';
import { branchAllowed, can } from '../rbac/service';
import { classesRouter } from './classes';
import { assertTrainer, lockKey, ownOnly, requireBotKey, syncZaloShifts } from './shared';
import { applyShiftMessage } from './shift-message';
import { notifyPtDone } from '../zalo/service';

export const ptBotRouter = Router();
export const ptRouter = Router();

type Row = PtSession & {
  member: Pick<Member, 'id' | 'code' | 'name' | 'phone'> | null;
  trainer: Pick<User, 'id' | 'name'>;
  contract: { code: string; sessionsLeft: number | null; sessionsTotal: number | null; package: { name: string } } | null;
};

const include = {
  member: { select: { id: true, code: true, name: true, phone: true } },
  trainer: { select: { id: true, name: true } },
  contract: { select: { code: true, sessionsLeft: true, sessionsTotal: true, package: { select: { name: true } } } },
} satisfies Prisma.PtSessionInclude;

const toApi = (s: Row) => ({
  id: s.id,
  branch_id: s.branchId,
  trainer: s.trainer,
  member: s.member,
  contract_id: s.contractId,
  contract_code: s.contract?.code ?? null,
  sessions_left: s.contract?.sessionsLeft ?? null,
  sessions_total: s.contract?.sessionsTotal ?? null,
  package_name: s.contract?.package.name ?? null,
  start_at: s.startAt.toISOString(),
  end_at: s.endAt.toISOString(),
  status: s.status,
  source: s.source,
  note: s.note,
  completed_at: s.completedAt?.toISOString() ?? null,
});

const PT_1ON_CATEGORIES = ['pt_1on1', 'pt_1on2'];

async function checkPtContract(tx: Tx, memberId: string, contractId: string, branchId: string, trainerId: string, category?: 'pt_1on1' | 'pt_1on2') {
  const elig = await ptEligibility(memberId);
  if (!elig.member_package.ok) throw conflict('MEMBER_PACKAGE_EXPIRED', 'Member package is no longer valid');
  await lockContract(tx, contractId);
  const c = await tx.contract.findUnique({ where: { id: contractId }, include: { package: { select: { category: true } } } });
  if (!c || c.memberId !== memberId || c.branchId !== branchId) throw notFound('Contract not found');
  if (!['active', 'expired'].includes(c.status) || c.sessionsTotal == null || !PT_1ON_CATEGORIES.includes(c.package.category)) {
    throw badRequest('CONTRACT_INVALID', 'Contract must be a usable PT 1:1 or 1:2 package');
  }
  if (c.ptUserId !== trainerId) throw conflict('PT_MISMATCH', 'This customer is not assigned to the selected PT');
  if (category && c.package.category !== category) throw conflict('PACKAGE_KIND_MISMATCH', category === 'pt_1on2' ? 'A 1-2 session needs two customers with a PT 1:2 package' : 'A 1-1 session needs a PT 1:1 package');
  if (!ptUsable({ status: c.status, endDate: c.endDate, sessionsTotal: c.sessionsTotal, category: c.package.category }, dateOnly(todayVN()))) {
    throw conflict('PT_USAGE_EXPIRED', 'PT package is past its usage deadline');
  }
  const planned = await tx.ptSession.count({ where: { contractId: c.id, status: 'scheduled' } });
  if ((c.sessionsLeft ?? 0) - planned <= 0) throw conflict('NO_SESSIONS', 'No sessions left on this contract');
}

const date = z.string().regex(DATE_RE);
const listSchema = z.object({
  from: date.optional(),
  to: date.optional(),
  trainer_id: z.string().uuid().optional(),
  member_id: z.string().uuid().optional(),
  status: z.enum(['scheduled', 'completed', 'cancelled', 'no_show']).optional(),
  branch_id: z.string().uuid().optional(),
});

ptRouter.use(authenticate);

ptRouter.get('/sessions', authorize('pt_sessions.read'), async (req, res) => {
  const q = listSchema.parse(req.query);
  const where: Prisma.PtSessionWhereInput = { ...branchFilter(req, q.branch_id) };
  if (q.from || q.to) where.startAt = { ...(q.from && { gte: dayRange(q.from).gte }), ...(q.to && { lt: dayRange(q.to).lt }) };
  if (q.status) where.status = q.status;
  if (q.member_id) where.memberId = q.member_id;
  where.trainerId = ownOnly(req) ? req.auth!.userId : q.trainer_id;
  const rows = await prisma.ptSession.findMany({ where, include, orderBy: { startAt: 'asc' }, take: 500 });
  const memberIds = [...new Set(rows.map((r) => r.memberId).filter((x): x is string => !!x))];
  const ins = memberIds.length && rows.length
    ? await prisma.checkin.findMany({
        where: { memberId: { in: memberIds }, result: 'allowed', checkedInAt: { gte: dayRange(vnDayOf(rows[0].startAt)).gte, lt: dayRange(vnDayOf(rows[rows.length - 1].startAt)).lt } },
        select: { memberId: true, checkedInAt: true },
        orderBy: { checkedInAt: 'asc' },
      })
    : [];
  const checkedInAt = (r: (typeof rows)[number]) => {
    const day = vnDayOf(r.startAt);
    const hit = ins.filter((c) => c.memberId === r.memberId && c.checkedInAt <= r.endAt && vnDayOf(c.checkedInAt) === day).pop();
    return hit?.checkedInAt.toISOString() ?? null;
  };
  res.json({ data: rows.map((r) => ({ ...toApi(r), checked_in_at: checkedInAt(r) })) });
});

const offRangeSchema = z.object({ from: z.string().regex(DATE_RE), to: z.string().regex(DATE_RE), branch_id: z.string().uuid().optional() });
const offBodySchema = z.object({ trainer_id: z.string().uuid(), date: z.string().regex(DATE_RE), off: z.boolean(), branch_id: z.string().uuid().optional() });

ptRouter.get('/off', authorize('pt_sessions.read'), async (req, res) => {
  const q = offRangeSchema.parse(req.query);
  const rows = await prisma.ptDayOff.findMany({ where: { ...branchFilter(req, q.branch_id), date: { gte: dateOnly(q.from), lte: dateOnly(q.to) } }, orderBy: { date: 'asc' } });
  res.json({ data: rows.map((r) => ({ trainer_id: r.trainerId, branch_id: r.branchId, date: r.date.toISOString().slice(0, 10) })) });
});

ptRouter.put('/off', authorize('pt_sessions.create'), async (req, res) => {
  const b = offBodySchema.parse(req.body);
  const branchId = writeBranch(req, b.branch_id);
  await assertTrainer(b.trainer_id, branchId);
  const key = { trainerId: b.trainer_id, branchId, date: dateOnly(b.date) };
  if (b.off) await prisma.ptDayOff.upsert({ where: { trainerId_branchId_date: key }, create: key, update: {} });
  else await prisma.ptDayOff.deleteMany({ where: key });
  await audit(req.auth!.userId, b.off ? 'pt.day_off.set' : 'pt.day_off.clear', { trainer_id: b.trainer_id, date: b.date }, req.ip, b.trainer_id);
  res.json({ data: { trainer_id: b.trainer_id, branch_id: branchId, date: b.date, off: b.off } });
});

ptRouter.get('/trainers', authorize('pt_sessions.read'), async (req, res) => {
  const branchId = z.string().uuid().optional().parse(req.query.branch_id);
  const bf = branchFilter(req, branchId);
  const users = await prisma.user.findMany({
    where: { status: 'active', userRoles: { some: { role: { key: 'trainer' }, ...(bf.branchId && { branchId: bf.branchId }) } } },
    select: { id: true, name: true, userRoles: { where: { role: { key: 'trainer' } }, select: { branch: { select: { id: true, name: true } } } } },
    orderBy: { name: 'asc' },
  });
  res.json({ data: users.map((u) => ({ id: u.id, name: u.name, branches: u.userRoles.flatMap((r) => (r.branch ? [r.branch] : [])) })) });
});

const createSchema = z.object({
  member_id: z.string().uuid().nullish(),
  trainer_id: z.string().uuid(),
  contract_id: z.string().uuid().nullish(),
  start_at: z.string().datetime({ offset: true }),
  duration_min: z.number().int().min(15).max(240).default(60),
  note: z.string().trim().max(500).nullish(),
  branch_id: z.string().uuid().optional(),
  quick: z.boolean().optional(),
  partner: z.object({ member_id: z.string().uuid(), contract_id: z.string().uuid() }).nullish(),
});

export type CreatePtInput = z.infer<typeof createSchema>;

export async function createPtSession(req: Request, b: z.infer<typeof createSchema>) {
  const branchId = writeBranch(req, b.branch_id);
  if (b.contract_id && !b.member_id) throw badRequest('MEMBER_REQUIRED', 'contract_id needs member_id');
  const startAt = new Date(b.start_at);
  const endAt = new Date(startAt.getTime() + b.duration_min * 60000);

  if (b.member_id) {
    const member = await prisma.member.findUnique({ where: { id: b.member_id } });
    if (!member || member.branchId !== branchId) throw notFound('Member not found');
  }
  await assertTrainer(b.trainer_id, branchId);

  const created = await prisma.$transaction(async (tx) => {
    await lockKey(tx, 'pt:' + b.trainer_id);
    const busy = (who: Prisma.PtSessionWhereInput) =>
      tx.ptSession.findFirst({ where: { status: { in: ['scheduled', 'completed'] }, startAt: { lt: endAt }, endAt: { gt: startAt }, ...who }, select: { id: true } });
    if (await busy({ trainerId: b.trainer_id })) throw conflict('PT_BUSY', 'Trainer already has a session in this time');
    if (b.member_id && (await busy({ memberId: b.member_id }))) throw conflict('MEMBER_BUSY', 'Member already has a session in this time');
    if (b.partner && !(b.member_id && b.contract_id)) throw badRequest('PAIR_INCOMPLETE', 'A 1-2 session needs two customers');
    if (b.partner && b.partner.member_id === b.member_id) throw badRequest('PAIR_DUPLICATE', 'The two customers must be different');
    const kind = b.partner ? 'pt_1on2' : b.contract_id ? 'pt_1on1' : undefined;
    if (b.member_id && b.contract_id) await checkPtContract(tx, b.member_id, b.contract_id, branchId, b.trainer_id, kind);
    if (b.partner) {
      const pm = await tx.member.findUnique({ where: { id: b.partner.member_id } });
      if (!pm || pm.branchId !== branchId) throw notFound('Member not found');
      if (await busy({ memberId: b.partner.member_id })) throw conflict('MEMBER_BUSY', 'Member already has a session in this time');
      await checkPtContract(tx, b.partner.member_id, b.partner.contract_id, branchId, b.trainer_id, 'pt_1on2');
    }
    const make = (memberId: string | null, contractId: string | null) =>
      tx.ptSession.create({
        data: { branchId, trainerId: b.trainer_id, memberId, contractId, startAt, endAt, note: b.note ?? null, source: b.quick ? 'quick' : 'manual', createdBy: req.auth!.userId },
        include,
      });
    const first = await make(b.member_id ?? null, b.contract_id ?? null);
    const second = b.partner ? await make(b.partner.member_id, b.partner.contract_id) : null;
    return { first, second };
  });
  await audit(req.auth!.userId, 'pt_session.created', { after: toApi(created.first) }, req.ip, created.first.id);
  if (created.second) await audit(req.auth!.userId, 'pt_session.created', { after: toApi(created.second) }, req.ip, created.second.id);
  return created;
}

ptRouter.post('/sessions', authorize('pt_sessions.create'), async (req, res) => {
  const created = await createPtSession(req, createSchema.parse(req.body));
  res.status(201).json({ data: toApi(created.first), ...(created.second && { partner: toApi(created.second) }) });
});

async function loadSession(req: Request) {
  const id = z.string().uuid().parse(req.params.id);
  const s = await prisma.ptSession.findUnique({ where: { id }, include });
  if (!s || !branchAllowed(req.access!, s.branchId)) throw notFound('Session not found');
  return s;
}

const assignSchema = z.object({
  member_id: z.string().uuid(),
  contract_id: z.string().uuid().nullish(),
  partner: z.object({ member_id: z.string().uuid(), contract_id: z.string().uuid() }).nullish(),
});

ptRouter.post('/sessions/:id/assign', async (req, res) => {
  const a = req.access!;
  if (!can(a, 'pt_sessions.create') && !can(a, 'pt_sessions.complete')) throw forbidden();
  const s = await loadSession(req);
  if (ownOnly(req) && s.trainerId !== req.auth!.userId) throw forbidden('Not your session');
  const b = assignSchema.parse(req.body);
  const member = await prisma.member.findUnique({ where: { id: b.member_id } });
  if (!member || member.branchId !== s.branchId) throw notFound('Member not found');
  const updated = await prisma.$transaction(async (tx) => {
    await lockKey(tx, 'pt:' + s.trainerId);
    const cur = await tx.ptSession.findUniqueOrThrow({ where: { id: s.id } });
    if (cur.status !== 'scheduled') throw conflict('NOT_SCHEDULED', 'Session is not in scheduled state');
    const clash = await tx.ptSession.findFirst({
      where: { id: { not: s.id }, memberId: b.member_id, status: { in: ['scheduled', 'completed'] }, startAt: { lt: cur.endAt }, endAt: { gt: cur.startAt } },
      select: { id: true },
    });
    if (clash) throw conflict('MEMBER_BUSY', 'Member already has a session in this time');
    if (b.partner && !b.contract_id) throw badRequest('PAIR_INCOMPLETE', 'A 1-2 session needs two customers');
    if (b.partner && b.partner.member_id === b.member_id) throw badRequest('PAIR_DUPLICATE', 'The two customers must be different');
    if (b.contract_id) await checkPtContract(tx, b.member_id, b.contract_id, s.branchId, s.trainerId, b.partner ? 'pt_1on2' : 'pt_1on1');
    let second: Prisma.PtSessionGetPayload<{ include: typeof include }> | null = null;
    if (b.partner) {
      const pm = await tx.member.findUnique({ where: { id: b.partner.member_id } });
      if (!pm || pm.branchId !== s.branchId) throw notFound('Member not found');
      const pClash = await tx.ptSession.findFirst({
        where: { memberId: b.partner.member_id, status: { in: ['scheduled', 'completed'] }, startAt: { lt: cur.endAt }, endAt: { gt: cur.startAt } },
        select: { id: true },
      });
      if (pClash) throw conflict('MEMBER_BUSY', 'Member already has a session in this time');
      await checkPtContract(tx, b.partner.member_id, b.partner.contract_id, s.branchId, s.trainerId, 'pt_1on2');
      second = await tx.ptSession.create({
        data: { branchId: s.branchId, trainerId: s.trainerId, memberId: b.partner.member_id, contractId: b.partner.contract_id, startAt: cur.startAt, endAt: cur.endAt, source: cur.source, createdBy: req.auth!.userId },
        include,
      });
    }
    const first = await tx.ptSession.update({ where: { id: s.id }, data: { memberId: b.member_id, contractId: b.contract_id ?? null }, include });
    return { first, second };
  });
  await audit(req.auth!.userId, 'pt_session.assigned', { after: toApi(updated.first) }, req.ip, s.id);
  if (updated.second) await audit(req.auth!.userId, 'pt_session.created', { after: toApi(updated.second) }, req.ip, updated.second.id);
  res.json({ data: toApi(updated.first), ...(updated.second && { partner: toApi(updated.second) }) });
});

const completeSchema = z.object({ signature: z.string().startsWith('data:image/png;base64,').max(400000).nullish() }).default({});

ptRouter.post('/sessions/:id/complete', authorize('pt_sessions.complete'), async (req, res) => {
  const s = await loadSession(req);
  const cb = completeSchema.parse(req.body);
  if (ownOnly(req) && s.trainerId !== req.auth!.userId) throw forbidden('Not your session');
  if (!s.memberId) throw conflict('NO_MEMBER', 'Assign a member before completing the session');
  if (!req.access!.roles.some((r) => CANCEL_OVERRIDE_ROLES.includes(r)) && vnDayOf(s.startAt) !== todayVN()) throw conflict('NOT_TODAY', 'Chỉ hoàn thành được buổi dạy trong ngày hôm đó');
  const elig = await ptEligibility(s.memberId);
  if (s.contractId && !elig.eligible) throw conflict('NOT_ELIGIBLE', 'Member package or PT package is no longer usable');
  const done = await prisma.$transaction(async (tx) => {
    if (s.contractId) await lockContract(tx, s.contractId);
    const flip = await tx.ptSession.updateMany({ where: { id: s.id, status: 'scheduled' }, data: { status: 'completed', completedAt: new Date(), ...(cb.signature ? { customerSignature: cb.signature, customerSignedAt: new Date() } : {}) } });
    if (flip.count === 0) throw conflict('NOT_SCHEDULED', 'Session is not in scheduled state');
    if (s.contractId) {
      const c = await tx.contract.findUniqueOrThrow({ where: { id: s.contractId } });
      if ((c.sessionsLeft ?? 0) <= 0) throw conflict('NO_SESSIONS', 'No sessions left on this contract');
      await tx.contract.update({ where: { id: c.id }, data: { sessionsLeft: { decrement: 1 } } });
      await addEvent(tx, c.id, 'pt_session_completed', req.auth!.userId, null, { pt_session_id: s.id });
    }
    return tx.ptSession.findUniqueOrThrow({ where: { id: s.id }, include });
  });
  await audit(req.auth!.userId, 'pt_session.completed', { after: toApi(done) }, req.ip, s.id);
  res.json({ data: toApi(done) });
  void notifyPtDone(s.id);
});

async function deduct(tx: Tx, s: PtSession, by: string, type: string) {
  if (!s.contractId) return;
  await lockContract(tx, s.contractId);
  const c = await tx.contract.findUniqueOrThrow({ where: { id: s.contractId } });
  if ((c.sessionsLeft ?? 0) <= 0) throw conflict('NO_SESSIONS', 'No sessions left on this contract');
  await tx.contract.update({ where: { id: c.id }, data: { sessionsLeft: { decrement: 1 } } });
  await addEvent(tx, c.id, type, by, null, { pt_session_id: s.id });
}

ptRouter.post('/sessions/:id/no-show', async (req, res) => {
  const a = req.access!;
  if (!can(a, 'pt_sessions.complete') && !can(a, 'pt_sessions.cancel')) throw forbidden();
  const s = await loadSession(req);
  if (ownOnly(req) && s.trainerId !== req.auth!.userId) throw forbidden('Not your session');
  if (!s.memberId) throw conflict('NO_MEMBER', 'Session has no member');
  const out = await prisma.$transaction(async (tx) => {
    const flip = await tx.ptSession.updateMany({ where: { id: s.id, status: 'scheduled' }, data: { status: 'no_show' } });
    if (flip.count === 0) throw conflict('NOT_SCHEDULED', 'Session is not in scheduled state');
    await deduct(tx, s, req.auth!.userId, 'pt_session_no_show');
    return tx.ptSession.findUniqueOrThrow({ where: { id: s.id }, include });
  });
  await audit(req.auth!.userId, 'pt_session.no_show', { before: toApi(s), after: toApi(out) }, req.ip, s.id);
  res.json({ data: toApi(out) });
});

const updateSchema = z.object({
  start_at: z.string().datetime({ offset: true }).optional(),
  duration_min: z.number().int().min(15).max(240).optional(),
  trainer_id: z.string().uuid().optional(),
  contract_id: z.string().uuid().nullable().optional(),
});

ptRouter.patch('/sessions/:id', authorize('pt_sessions.create'), async (req, res) => {
  const s = await loadSession(req);
  const b = updateSchema.parse(req.body);
  const trainerId = b.trainer_id ?? s.trainerId;
  const startAt = b.start_at ? new Date(b.start_at) : s.startAt;
  const endAt = new Date(startAt.getTime() + (b.duration_min ?? Math.round((s.endAt.getTime() - s.startAt.getTime()) / 60000)) * 60000);
  const contractId = b.contract_id === undefined ? s.contractId : b.contract_id;
  if (contractId && !s.memberId) throw badRequest('MEMBER_REQUIRED', 'contract_id needs a member');
  if (trainerId !== s.trainerId) await assertTrainer(trainerId, s.branchId);
  const out = await prisma.$transaction(async (tx) => {
    await lockKey(tx, 'pt:' + trainerId);
    const cur = await tx.ptSession.findUniqueOrThrow({ where: { id: s.id } });
    if (cur.status !== 'scheduled') throw conflict('NOT_SCHEDULED', 'Session is not in scheduled state');
    const busy = (who: Prisma.PtSessionWhereInput) =>
      tx.ptSession.findFirst({ where: { id: { not: s.id }, status: { in: ['scheduled', 'completed'] }, startAt: { lt: endAt }, endAt: { gt: startAt }, ...who }, select: { id: true } });
    if (await busy({ trainerId })) throw conflict('PT_BUSY', 'Trainer already has a session in this time');
    if (s.memberId && (await busy({ memberId: s.memberId }))) throw conflict('MEMBER_BUSY', 'Member already has a session in this time');
    if (s.memberId && contractId && contractId !== s.contractId) await checkPtContract(tx, s.memberId, contractId, s.branchId, trainerId);
    return tx.ptSession.update({ where: { id: s.id }, data: { trainerId, startAt, endAt, contractId }, include });
  });
  await audit(req.auth!.userId, 'pt_session.updated', { before: toApi(s), after: toApi(out) }, req.ip, s.id);
  res.json({ data: toApi(out) });
});

ptRouter.patch('/sessions/:id/note', authorize('pt_sessions.create'), async (req, res) => {
  const s = await loadSession(req);
  const b = z.object({ note: z.string().trim().max(500).nullable() }).parse(req.body);
  await prisma.ptSession.update({ where: { id: s.id }, data: { note: b.note || null } });
  await audit(req.auth!.userId, 'pt_session.note_updated', { before: s.note, after: b.note || null }, req.ip, s.id);
  res.json({ data: { id: s.id } });
});

const FREE_CANCEL_MIN = 90;
const CANCEL_OVERRIDE_ROLES = ['super_admin', 'owner', 'branch_manager'];
const cancelSchema = z.object({ cancel_free: z.boolean().optional() }).default({});

ptRouter.post('/sessions/:id/cancel', authorize('pt_sessions.cancel'), async (req, res) => {
  const s = await loadSession(req);
  const b = cancelSchema.parse(req.body ?? {});
  if (b.cancel_free && !req.access!.roles.some((r) => CANCEL_OVERRIDE_ROLES.includes(r))) throw forbidden('Only owner or manager can cancel for free');
  const late = !b.cancel_free && !!s.memberId && s.startAt.getTime() - Date.now() < FREE_CANCEL_MIN * 60000;
  const out = await prisma.$transaction(async (tx) => {
    const flip = await tx.ptSession.updateMany({ where: { id: s.id, status: 'scheduled' }, data: { status: late ? 'no_show' : 'cancelled' } });
    if (flip.count === 0) throw conflict('NOT_SCHEDULED', 'Session is not in scheduled state');
    if (late) await deduct(tx, s, req.auth!.userId, 'pt_session_late_cancel');
    return tx.ptSession.findUniqueOrThrow({ where: { id: s.id }, include });
  });
  await audit(req.auth!.userId, late ? 'pt_session.late_cancelled' : 'pt_session.cancelled', { before: toApi(s), after: toApi(out) }, req.ip, s.id);
  res.json({ data: toApi(out) });
});

ptRouter.post('/sessions/:id/discard', authorize('pt_sessions.create'), async (req, res) => {
  const s = await loadSession(req);
  if (s.source !== 'quick') throw conflict('NOT_QUICK', 'Only quick sessions can be discarded');
  const flip = await prisma.ptSession.updateMany({ where: { id: s.id, status: 'scheduled' }, data: { status: 'cancelled' } });
  if (flip.count === 0) throw conflict('NOT_SCHEDULED', 'Session is not in scheduled state');
  await audit(req.auth!.userId, 'pt_session.discarded', { before: toApi(s) }, req.ip, s.id);
  res.json({ data: { ok: true } });
});

ptRouter.use('/classes', classesRouter);

const botSchema = z.object({
  branch_id: z.string().uuid(),
  trainer_id: z.string().uuid(),
  date,
  hours: z.array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)).max(24),
});

ptBotRouter.post('/shifts', async (req, res) => {
  requireBotKey(req);
  const b = botSchema.parse(req.body);
  await assertTrainer(b.trainer_id, b.branch_id);
  res.json({ data: await syncZaloShifts(b.branch_id, b.trainer_id, b.date, b.hours) });
});

const messageSchema = z.object({
  branch_id: z.string().uuid(),
  text: z.string().min(1).max(4000),
  sent_at: z.string().datetime({ offset: true }).optional(),
});

ptBotRouter.post('/message', async (req, res) => {
  requireBotKey(req);
  const b = messageSchema.parse(req.body);
  res.json({ data: await applyShiftMessage(b.branch_id, b.text, b.sent_at ? new Date(b.sent_at) : new Date()) });
});

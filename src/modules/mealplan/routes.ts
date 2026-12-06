import { Router, type Request } from 'express';
import { z } from 'zod';
import { audit } from '../../lib/audit';
import { notFound } from '../../lib/errors';
import { prisma } from '../../lib/prisma';
import { authenticate, authorize } from '../../middlewares/auth';
import { branchAllowed } from '../rbac/service';
import { deliver } from '../pt/booking-mail';
import { badRequest } from '../../lib/errors';
import { listPlans, prefillFor, savePlan, updatePlan } from './service';

export const mealPlanRouter = Router();
mealPlanRouter.use(authenticate);

const uuid = z.string().uuid();

async function scopedMember(req: Request, id: string) {
  const m = await prisma.member.findUnique({ where: { id }, select: { id: true, branchId: true } });
  if (!m || !branchAllowed(req.access!, m.branchId)) throw notFound('Member not found');
  return m;
}

mealPlanRouter.get('/:id/meal-plans', authorize('mealplan.read'), async (req, res) => {
  const m = await scopedMember(req, uuid.parse(req.params.id));
  res.json({ data: await listPlans(m.id), meta: { prefill: await prefillFor(m.id) } });
});

mealPlanRouter.post('/:id/meal-plans', authorize('mealplan.create'), async (req, res) => {
  const m = await scopedMember(req, uuid.parse(req.params.id));
  const userId = req.auth!.userId;
  const r = await savePlan(m.id, userId, req.body);
  await audit(userId, 'mealplan.created', { meal_plan_id: r.id, member_id: m.id }, req.ip, r.id);
  res.status(201).json({ data: { id: r.id } });
});

const emailBody = z.object({ filename: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9._-]+\.pdf$/), pdf_base64: z.string().min(100).max(1_300_000).regex(/^[A-Za-z0-9+/=]+$/) });
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

mealPlanRouter.post('/:id/meal-plans/email', authorize('mealplan.read'), async (req, res) => {
  const m = await scopedMember(req, uuid.parse(req.params.id));
  const b = emailBody.parse(req.body);
  const mem = await prisma.member.findUniqueOrThrow({ where: { id: m.id }, select: { name: true, email: true } });
  const to = mem.email?.trim();
  if (!to) throw badRequest('NO_EMAIL', 'Khách chưa có email');
  await deliver(to, 'Bảng dinh dưỡng cá nhân - TH Gym', `<p>Chào ${esc(mem.name)},</p><p>TH Gym gửi bạn bảng dinh dưỡng cá nhân, được đính kèm trong email này.</p><p>Hẹn gặp bạn tại TH Gym.</p>`, undefined, [{ filename: b.filename, content: b.pdf_base64 }]);
  await audit(req.auth!.userId, 'mealplan.emailed', { member_id: m.id }, req.ip, m.id);
  res.json({ data: { sent: true, to } });
});

mealPlanRouter.put('/:id/meal-plans/:planId', authorize('mealplan.update'), async (req, res) => {
  const m = await scopedMember(req, uuid.parse(req.params.id));
  const planId = uuid.parse(req.params.planId);
  await updatePlan(m.id, planId, req.body);
  await audit(req.auth!.userId, 'mealplan.updated', { meal_plan_id: planId, member_id: m.id }, req.ip, planId);
  res.json({ data: { id: planId } });
});

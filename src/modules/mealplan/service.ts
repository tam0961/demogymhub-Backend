import { z } from 'zod';
import { badRequest, conflict, notFound } from '../../lib/errors';
import { prisma } from '../../lib/prisma';

export const createSchema = z.object({
  inbody_id: z.string().uuid(),
  inputs: z.object({
    gender: z.enum(['female', 'male']),
    age: z.number().int().min(10).max(90),
    height: z.number().min(100).max(250),
    weight: z.number().min(20).max(300),
    habit: z.enum(['eat_out', 'cook', 'mixed']),
    allergies: z.string().trim().max(300).default(''),
    body_type: z.enum(['I', 'O', 'V']),
    goal: z.enum(['lose', 'maintain', 'gain']),
    activity: z.enum(['sedentary', 'light', 'moderate', 'heavy']),
  }),
  result: z.record(z.string(), z.unknown()),
});

export async function prefillFor(memberId: string) {
  const m = await prisma.member.findUnique({ where: { id: memberId }, select: { gender: true, dob: true } });
  const age = m?.dob ? Math.floor((Date.now() - m.dob.getTime()) / 31557600000) : null;
  return { gender: m?.gender === 'male' || m?.gender === 'female' ? m.gender : null, age };
}

export async function listPlans(memberId: string) {
  const rows = await prisma.mealPlan.findMany({ where: { memberId }, orderBy: { createdAt: 'desc' }, take: 50 });
  const users = await prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.createdBy).filter((x): x is string => !!x))] } }, select: { id: true, name: true } });
  const by = new Map(users.map((u) => [u.id, u.name]));
  return rows.map((r) => ({ id: r.id, member_id: r.memberId, inbody_id: r.inbodyId, inputs: r.inputs, result: r.result, created_by_name: r.createdBy ? (by.get(r.createdBy) ?? null) : null, created_at: r.createdAt }));
}

async function checkInputs(memberId: string, inbodyId: string, i: z.infer<typeof createSchema>['inputs']) {
  const pf = await prefillFor(memberId);
  if (!pf.gender || pf.age == null) throw badRequest('PROFILE_INCOMPLETE', 'Hồ sơ khách thiếu giới tính hoặc ngày sinh');
  const rec = await prisma.inbodyRecord.findUnique({ where: { id: inbodyId }, select: { memberId: true, weight: true, height: true } });
  if (!rec || rec.memberId !== memberId) throw notFound('InBody record not found');
  if (i.gender !== pf.gender || i.age !== pf.age || i.weight !== Number(rec.weight) || i.height !== Number(rec.height)) throw badRequest('INPUT_MISMATCH', 'Số liệu không khớp hồ sơ khách và lần đo InBody');
}

export async function savePlan(memberId: string, userId: string, body: unknown) {
  const b = createSchema.parse(body);
  await checkInputs(memberId, b.inbody_id, b.inputs);
  if (await prisma.mealPlan.findUnique({ where: { inbodyId: b.inbody_id }, select: { id: true } })) throw conflict('PLAN_EXISTS', 'Lần đo này đã có meal plan');
  const r = await prisma.mealPlan.create({ data: { memberId, inbodyId: b.inbody_id, inputs: b.inputs, result: b.result as object, createdBy: userId } });
  return r;
}

export async function updatePlan(memberId: string, planId: string, body: unknown) {
  const b = createSchema.omit({ inbody_id: true }).parse(body);
  const plan = await prisma.mealPlan.findUnique({ where: { id: planId } });
  if (!plan || plan.memberId !== memberId) throw notFound('Meal plan not found');
  await checkInputs(memberId, plan.inbodyId, b.inputs);
  return prisma.mealPlan.update({ where: { id: planId }, data: { inputs: b.inputs, result: b.result as object } });
}

import { Router, type Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { audit } from '../../lib/audit';
import { DATE_RE, dayRange } from '../../lib/dates';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors';
import { hashPassword, randomToken } from '../../lib/crypto';
import { prisma } from '../../lib/prisma';
import { redis } from '../../lib/redis';
import { authenticate, authorize } from '../../middlewares/auth';
import { makeMatcher } from '../../lib/search';
import { RECEPTIONIST_TOGGLES, ROLES } from '../rbac/permissions';
import { assignRole, invalidateAccess } from '../rbac/service';

export const adminRouter = Router();
const RANK: Record<string, number> = {
  super_admin: 100,
  owner: 80,
  branch_manager: 60,
  receptionist: 40,
  sales: 40,
  accountant: 40,
  trainer: 30,
  member: 10,
};
const GLOBAL = new Set(ROLES.filter((r) => r.global).map((r) => r.key));
const uuid = z.string().uuid();
const page = { page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(20) };

async function guardRole(req: Request, roleKey: string, action: string) {
  const mine = req.access!.roles;
  const isSuper = mine.includes('super_admin');
  const ownRank = Math.max(0, ...mine.map((r) => RANK[r] ?? 0));
  const deny = async (msg: string) => {
    await audit(req.auth!.userId, 'permission.checked.denied', { permission: `roles.${action}`, role: roleKey, method: req.method, path: req.originalUrl }, req.ip);
    throw forbidden(msg);
  };
  if ((roleKey === 'super_admin' || roleKey === 'owner') && !isSuper) return deny('Only super_admin can manage super_admin or owner roles');
  if ((RANK[roleKey] ?? 0) > ownRank) return deny('Cannot manage a role higher than your own');
}

adminRouter.get('/roles', authenticate, authorize('roles.read'), async (_req, res) => {
  const roles = await prisma.role.findMany({ orderBy: { id: 'asc' }, include: { rolePermissions: { include: { permission: true } } } });
  res.json({
    data: roles.map((r) => ({
      id: r.id,
      key: r.key,
      name: r.name,
      is_system: r.isSystem,
      global: GLOBAL.has(r.key),
      permissions: r.rolePermissions.map((rp) => rp.permission.key).sort(),
    })),
  });
});

const LOGIN_ROLES = ['super_admin', 'owner', 'receptionist'];

adminRouter.put('/roles/receptionist/permissions', authenticate, authorize('roles.assign'), async (req, res) => {
  if (!req.access!.roles.some((r) => r === 'super_admin' || r === 'owner')) throw forbidden('Only the owner can change receptionist permissions');
  const b = z.object({ permissions: z.array(z.string()).max(50) }).parse(req.body);
  const bad = b.permissions.filter((k) => !RECEPTIONIST_TOGGLES.includes(k));
  if (bad.length) throw badRequest('PERMISSION_NOT_GRANTABLE', `Cannot change: ${bad.join(', ')}`);
  const role = await prisma.role.findUniqueOrThrow({ where: { key: 'receptionist' } });
  const keys = await prisma.permission.findMany({ where: { key: { in: b.permissions } } });
  await prisma.$transaction([
    prisma.rolePermission.deleteMany({ where: { roleId: role.id, permission: { key: { in: RECEPTIONIST_TOGGLES } } } }),
    prisma.rolePermission.createMany({ data: keys.map((p) => ({ roleId: role.id, permissionId: p.id })) }),
  ]);
  const users = await prisma.userRole.findMany({ where: { roleId: role.id }, select: { userId: true } });
  await Promise.all([...new Set(users.map((u) => u.userId))].map((id) => invalidateAccess(id)));
  await audit(req.auth!.userId, 'role.permissions_updated', { role: 'receptionist', granted: b.permissions }, req.ip);
  res.json({ data: { permissions: keys.map((p) => p.key).sort() } });
});

adminRouter.get('/permissions', authenticate, authorize('roles.read'), async (_req, res) => {
  const rows = await prisma.permission.findMany({ orderBy: { key: 'asc' } });
  res.json({ data: rows.map((p) => ({ id: p.id, key: p.key, resource: p.resource, action: p.action })) });
});

adminRouter.get('/users', authenticate, authorize('roles.read'), async (req, res) => {
  const q = z.object({ q: z.string().trim().max(100).optional(), scope: z.enum(['login']).optional(), ...page }).parse(req.query);
  const where: Prisma.UserWhereInput = {
    ...(q.scope === 'login' ? { userRoles: { some: { role: { key: { in: LOGIN_ROLES } } } } } : {}),
  };
  if (q.q) {
    const m = makeMatcher(q.q);
    const cand = await prisma.user.findMany({ where, select: { id: true, name: true, email: true } });
    where.id = { in: cand.filter((u) => m([u.name, u.email])).map((u) => u.id) };
  }
  const [total, rows] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (q.page - 1) * q.limit,
      take: q.limit,
      include: { userRoles: { include: { role: true, branch: true } } },
    }),
  ]);
  res.json({
    data: rows.map((u) => ({
      id: u.id,
      email: u.email,
      name: u.name,
      employee_no: u.employeeNo,
      has_stats_passcode: !!u.statsPasscodeHash,
      status: u.status,
      last_login_at: u.lastLoginAt,
      created_at: u.createdAt,
      roles: u.userRoles.map((ur) => ({
        id: ur.id,
        role: ur.role.key,
        branch_id: ur.branchId,
        branch_code: ur.branch?.code ?? null,
        expires_at: ur.expiresAt,
      })),
    })),
    meta: { page: q.page, limit: q.limit, total },
  });
});

const createUserSchema = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().toLowerCase().min(3).max(100).regex(/^[a-z0-9._@+-]+$/),
  password: z.string().min(10).max(100).optional(),
  role: z.string().min(1).max(50),
  branch_id: uuid.nullish(),
});

adminRouter.post('/users', authenticate, authorize('roles.assign'), async (req, res) => {
  const b = createUserSchema.parse(req.body);
  const def = ROLES.find((r) => r.key === b.role);
  if (!def || b.role === 'member') throw badRequest('ROLE_INVALID', 'Unknown or unsupported role');
  await guardRole(req, b.role, 'assign');
  if (!def.global && !b.branch_id) throw badRequest('BRANCH_REQUIRED', 'This role needs a branch');
  if (b.branch_id && !(await prisma.branch.findUnique({ where: { id: b.branch_id }, select: { id: true } }))) throw notFound('Branch not found');
  if (await prisma.user.findUnique({ where: { email: b.email }, select: { id: true } })) throw conflict('EMAIL_TAKEN', 'Email already used');
  const generated = b.password ? null : randomToken().slice(0, 14);
  const user = await prisma.user.create({
    data: { email: b.email, name: b.name, passwordHash: await hashPassword(b.password ?? generated!), emailVerified: true },
  });
  await assignRole(user.id, b.role, def.global ? null : b.branch_id!, req.auth!.userId);
  await audit(req.auth!.userId, 'user.created', { email: user.email, role: b.role, branch_id: b.branch_id ?? null }, req.ip, user.id);
  res.status(201).json({ data: { id: user.id, email: user.email, name: user.name, password: generated } });
});

adminRouter.put('/users/:id/stats-passcode', authenticate, authorize('roles.assign'), async (req, res) => {
  const userId = uuid.parse(req.params.id);
  const b = z.object({ passcode: z.string().regex(/^\d{6}$/).nullable() }).parse(req.body);
  const target = await prisma.user.findUnique({ where: { id: userId }, include: { userRoles: { include: { role: true } } } });
  if (!target) throw notFound('User not found');
  if (!target.userRoles.some((ur) => ur.role.key === 'receptionist')) throw badRequest('NOT_RECEPTIONIST', 'Passcode chỉ dành cho lễ tân');
  await prisma.user.update({ where: { id: userId }, data: { statsPasscodeHash: b.passcode ? await hashPassword(b.passcode) : null } });
  await redis.del(`stats-pass:fail:${userId}`);
  await audit(req.auth!.userId, b.passcode ? 'user.stats_passcode_set' : 'user.stats_passcode_removed', {}, req.ip, userId);
  res.json({ data: { id: userId, has_stats_passcode: !!b.passcode } });
});

adminRouter.post('/users/:id/roles', authenticate, authorize('roles.assign'), async (req, res) => {
  const userId = uuid.parse(req.params.id);
  const b = z.object({ role: z.string().min(1).max(50), branch_id: uuid.nullish() }).parse(req.body);
  const role = await prisma.role.findUnique({ where: { key: b.role } });
  if (!role) throw notFound('Role not found');
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
  if (!user) throw notFound('User not found');
  await guardRole(req, b.role, 'assign');
  const global = GLOBAL.has(b.role);
  if (!global && !b.branch_id) throw badRequest('BRANCH_REQUIRED', `Role ${b.role} needs a branch_id`);
  if (b.branch_id && !(await prisma.branch.findUnique({ where: { id: b.branch_id }, select: { id: true } }))) throw notFound('Branch not found');
  const branchId = global ? null : (b.branch_id ?? null);
  await assignRole(userId, b.role, branchId, req.auth!.userId);
  await audit(req.auth!.userId, 'role.assigned', { role: b.role, branch_id: branchId }, req.ip, userId);
  const ur = await prisma.userRole.findFirstOrThrow({ where: { userId, roleId: role.id, branchId } });
  res.status(201).json({ data: { id: ur.id, user_id: userId, role: b.role, branch_id: ur.branchId } });
});

adminRouter.delete('/users/:id/roles/:userRoleId', authenticate, authorize('roles.assign'), async (req, res) => {
  const userId = uuid.parse(req.params.id);
  const urId = uuid.parse(req.params.userRoleId);
  const ur = await prisma.userRole.findFirst({ where: { id: urId, userId }, include: { role: true } });
  if (!ur) throw notFound('Role assignment not found');
  await guardRole(req, ur.role.key, 'revoke');
  await prisma.userRole.delete({ where: { id: urId } });
  await invalidateAccess(userId);
  await audit(req.auth!.userId, 'role.revoked', { role: ur.role.key, branch_id: ur.branchId }, req.ip, userId);
  res.json({ data: { id: urId } });
});

adminRouter.get('/audit-logs', authenticate, authorize('system.view_audit_log'), async (req, res) => {
  const q = z
    .object({
      actor: uuid.optional(),
      action: z.string().trim().max(100).optional(),
      from: z.string().regex(DATE_RE).optional(),
      to: z.string().regex(DATE_RE).optional(),
      ...page,
    })
    .parse(req.query);
  const where: Prisma.AccessAuditWhereInput = {};
  if (q.actor) where.actorId = q.actor;
  if (q.action) where.action = { contains: q.action };
  if (q.from || q.to) {
    where.createdAt = { ...(q.from && { gte: dayRange(q.from).gte }), ...(q.to && { lt: dayRange(q.to).lt }) };
  }
  const [total, rows] = await Promise.all([
    prisma.accessAudit.count({ where }),
    prisma.accessAudit.findMany({ where, orderBy: { id: 'desc' }, skip: (q.page - 1) * q.limit, take: q.limit }),
  ]);
  const actorIds = [...new Set(rows.map((a) => a.actorId).filter((x): x is string => !!x))];
  const actors = actorIds.length ? await prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, email: true } }) : [];
  const emailOf = new Map(actors.map((u) => [u.id, u.email]));
  res.json({
    data: rows.map((a) => ({
      id: a.id.toString(),
      actor_id: a.actorId,
      actor_email: a.actorId ? (emailOf.get(a.actorId) ?? null) : null,
      target_id: a.targetId,
      action: a.action,
      metadata: a.metadata,
      ip: a.ip,
      created_at: a.createdAt,
    })),
    meta: { page: q.page, limit: q.limit, total },
  });
});

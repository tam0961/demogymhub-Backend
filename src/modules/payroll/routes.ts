import { Router } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { audit } from '../../lib/audit';
import { badRequest, conflict, notFound } from '../../lib/errors';
import { prisma } from '../../lib/prisma';
import { authenticate, authorize } from '../../middlewares/auth';
import { POSITIONS, TAX_MODES, sumRows, type PayrollRow } from './calc';
import { computeStaffSheets } from './detail';
import { computePtStats } from './ptstats';
import { computePreview, getPayrollSettings, savePayrollSettings } from './service';
import { SCRIPT_URL_RE, ensureSheetSecret, exportPayrollSheets, folderIdOf, getSheetCfg, readExport, saveSheetCfg, validFolderId } from './sheet-export';
import { payrollSheetScriptCode } from './sheet-script';
import { currentMonthVN, readSnapshot, refreshSnapshots } from './snapshot';

export const payrollRouter = Router();
payrollRouter.use(authenticate);

const uuid = z.string().uuid();
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);

const tiers = (allowEmpty: boolean) =>
  z
    .array(z.object({ upTo: z.number().int().positive().nullable(), rate: z.number().min(0).max(100) }))
    .min(allowEmpty ? 0 : 1)
    .max(10)
    .refine((t) => t.every((x, i) => (i === t.length - 1 ? x.upTo === null : x.upTo !== null && (i === 0 || x.upTo > (t[i - 1].upTo as number)))), 'Tiers must increase and the last tier must have upTo null');

const settingsSchema = z
  .object({
    memberTiers: tiers(false),
    ptTiers: tiers(false),
    marketingTiers: tiers(false),
    ptImmediateShare: z.number().min(0).max(1),
    ptSessionShare: z.number().min(0).max(1),
    classRate: z.number().int().min(0),
    insuranceRate: z.number().min(0).max(100),
    insuranceBase: z.number().int().min(0).nullable().default(5_500_000),
    fixedTax: z.number().int().min(0).default(0),
    partTimeTaxRate: z.number().min(0).max(100),
    taxBrackets: tiers(true),
    personalDeduction: z.number().int().min(0).nullable(),
    dependentDeduction: z.number().int().min(0).nullable(),
  })
  .refine((s) => Math.abs(s.ptImmediateShare + s.ptSessionShare - 1) < 1e-9, 'ptImmediateShare + ptSessionShare must equal 1');

const profileSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  position: z.enum(POSITIONS),
  base_salary: z.number().int().min(0),
  has_insurance: z.boolean(),
  tax_mode: z.enum(TAX_MODES),
  dependents: z.number().int().min(0).max(20),
  active: z.boolean(),
});

payrollRouter.get('/settings', authorize('payroll.read'), async (_req, res) => {
  res.json({ data: await getPayrollSettings() });
});

payrollRouter.put('/settings', authorize('payroll.manage'), async (req, res) => {
  const b = settingsSchema.parse(req.body);
  const saved = await savePayrollSettings(b);
  await audit(req.auth!.userId, 'payroll.settings_updated', {}, req.ip);
  res.json({ data: saved });
});

payrollRouter.get('/profiles', authorize('payroll.read'), async (_req, res) => {
  const users = await prisma.user.findMany({
    where: { status: 'active', staffProfile: { active: true } },
    select: {
      id: true,
      name: true,
      email: true,
      payrollProfile: true,
      userRoles: { select: { role: { select: { key: true } }, branch: { select: { code: true } } } },
    },
    orderBy: { name: 'asc' },
  });
  res.json({
    data: users.map((u) => ({
      user_id: u.id,
      name: u.name,
      email: u.email,
      roles: [...new Set(u.userRoles.map((r) => r.role.key))],
      branch_codes: [...new Set(u.userRoles.map((r) => r.branch?.code).filter((c): c is string => !!c))],
      profile: u.payrollProfile
        ? {
            position: u.payrollProfile.position,
            base_salary: u.payrollProfile.baseSalary,
            has_insurance: u.payrollProfile.hasInsurance,
            tax_mode: u.payrollProfile.taxMode,
            dependents: u.payrollProfile.dependents,
            active: u.payrollProfile.active,
          }
        : null,
    })),
  });
});

payrollRouter.put('/profiles/:userId', authorize('payroll.manage'), async (req, res) => {
  const userId = uuid.parse(req.params.userId);
  const b = profileSchema.parse(req.body);
  if (!(await prisma.user.findUnique({ where: { id: userId }, select: { id: true } }))) throw notFound('User not found');
  const data = { position: b.position, baseSalary: b.base_salary, hasInsurance: b.has_insurance, taxMode: b.tax_mode, dependents: b.dependents, active: b.active };
  const p = await prisma.payrollProfile.upsert({ where: { userId }, update: data, create: { userId, ...data } });
  if (b.name !== undefined) await prisma.user.update({ where: { id: userId }, data: { name: b.name } });
  const sp = await prisma.staffProfile.findUnique({ where: { userId }, select: { position: true } });
  if (sp && !(b.position === 'other' && sp.position === 'reception') && sp.position !== b.position) {
    await prisma.staffProfile.update({ where: { userId }, data: { position: b.position } });
  }
  await audit(req.auth!.userId, 'payroll.profile_updated', { user_id: userId, position: b.position }, req.ip, userId);
  res.json({ data: { position: p.position, base_salary: p.baseSalary, has_insurance: p.hasInsurance, tax_mode: p.taxMode, dependents: p.dependents, active: p.active } });
});

async function branchUserIds(branchId: string): Promise<Set<string>> {
  const rows = await prisma.userRole.findMany({ where: { OR: [{ branchId }, { branchId: null }] }, select: { userId: true } });
  return new Set(rows.map((r) => r.userId));
}

payrollRouter.get('/preview', authorize('payroll.read'), async (req, res) => {
  const q = z.object({ month, branch_id: uuid.optional() }).parse(req.query);
  const period = await prisma.payrollPeriod.findUnique({ where: { month: q.month } });
  if (period?.status === 'closed' && period.snapshot) {
    let rows = (period.snapshot as unknown as { rows: PayrollRow[] }).rows;
    if (q.branch_id) {
      const ids = await branchUserIds(q.branch_id);
      rows = rows.filter((r) => ids.has(r.user_id));
    }
    return res.json({ data: { month: q.month, status: 'closed', rows, totals: sumRows(rows) } });
  }
  if (q.month === currentMonthVN()) {
    const snap = await readSnapshot('preview', q.month, q.branch_id);
    return res.json({ data: { ...(snap.data as object), updated_at: snap.updated_at } });
  }
  res.json({ data: await computePreview(q.month, q.branch_id) });
});

payrollRouter.get('/pt-stats', authorize('payroll.read'), async (req, res) => {
  const q = z.object({ month, branch_id: uuid.optional() }).parse(req.query);
  if (q.month === currentMonthVN()) {
    const snap = await readSnapshot('ptstats', q.month, q.branch_id);
    return res.json({ data: { ...(snap.data as object), updated_at: snap.updated_at } });
  }
  res.json({ data: await computePtStats(q.month, q.branch_id) });
});

payrollRouter.post('/refresh', authorize('payroll.manage'), async (req, res) => {
  const b = z.object({ month }).parse(req.body);
  if (b.month === currentMonthVN()) await refreshSnapshots(b.month);
  res.json({ data: { month: b.month, refreshed: b.month === currentMonthVN() } });
});

payrollRouter.put('/adjustments', authorize('payroll.manage'), async (req, res) => {
  const b = z.object({ user_id: uuid, month, penalty: z.number().int().min(0), adjustment: z.number().int(), note: z.string().trim().max(300).nullish() }).parse(req.body);
  const period = await prisma.payrollPeriod.findUnique({ where: { month: b.month } });
  if (period?.status === 'closed') throw conflict('PERIOD_CLOSED', 'This month is closed');
  if (!(await prisma.user.findUnique({ where: { id: b.user_id }, select: { id: true } }))) throw notFound('User not found');
  const a = await prisma.payrollAdjustment.upsert({
    where: { userId_month: { userId: b.user_id, month: b.month } },
    update: { penalty: b.penalty, adjustment: b.adjustment, note: b.note ?? null },
    create: { userId: b.user_id, month: b.month, penalty: b.penalty, adjustment: b.adjustment, note: b.note ?? null },
  });
  if (b.month === currentMonthVN()) await refreshSnapshots(b.month);
  await audit(req.auth!.userId, 'payroll.adjustment_saved', { user_id: b.user_id, month: b.month, penalty: b.penalty, adjustment: b.adjustment }, req.ip, b.user_id);
  res.json({ data: { user_id: a.userId, month: a.month, penalty: a.penalty, adjustment: a.adjustment, note: a.note } });
});

payrollRouter.post('/close', authorize('payroll.manage'), async (req, res) => {
  const b = z.object({ month }).parse(req.body);
  const existing = await prisma.payrollPeriod.findUnique({ where: { month: b.month } });
  if (existing?.status === 'closed') throw conflict('PERIOD_CLOSED', 'This month is already closed');
  const sessionPayByKey = new Map<string, number>();
  const preview = await computePreview(b.month, undefined, { sessionPayByKey });
  const details = await computeStaffSheets(b.month, preview.rows, sessionPayByKey);
  const closedAt = new Date();
  const snapshot = { rows: preview.rows, totals: preview.totals, details } as unknown as Prisma.InputJsonValue;
  await prisma.payrollPeriod.upsert({
    where: { month: b.month },
    update: { status: 'closed', snapshot, closedBy: req.auth!.userId, closedAt },
    create: { month: b.month, status: 'closed', snapshot, closedBy: req.auth!.userId, closedAt },
  });
  await audit(req.auth!.userId, 'payroll.period_closed', { month: b.month, rows: preview.rows.length }, req.ip);
  const cfg = await getSheetCfg();
  const sheets = cfg.url && cfg.secret ? 'running' : 'not_configured';
  if (sheets === 'running') void exportPayrollSheets(b.month);
  res.json({ data: { month: b.month, status: 'closed', closed_at: closedAt.toISOString(), sheets } });
});

const sheetsView = async (m: string) => {
  const e = await readExport(m);
  const period = await prisma.payrollPeriod.findUnique({ where: { month: m } });
  const rows = ((period?.snapshot as { rows?: PayrollRow[] } | null)?.rows ?? []).map((r) => ({ user_id: r.user_id, name: r.name, url: e?.links[r.user_id] ?? null, error: e?.failed[r.user_id] ?? null }));
  return { month: m, configured: !!(await getSheetCfg()).url, status: e?.status ?? null, at: e?.at ?? null, url: e?.url ?? null, error: e?.error ?? null, staff: rows };
};

payrollRouter.get('/sheets', authorize('payroll.manage'), async (req, res) => {
  const q = z.object({ month }).parse(req.query);
  const period = await prisma.payrollPeriod.findUnique({ where: { month: q.month } });
  if (!period || period.status !== 'closed') throw conflict('NOT_CLOSED', 'This month is not closed');
  res.json({ data: await sheetsView(q.month) });
});

payrollRouter.post('/sheets/retry', authorize('payroll.manage'), async (req, res) => {
  const b = z.object({ month }).parse(req.body);
  const period = await prisma.payrollPeriod.findUnique({ where: { month: b.month } });
  if (!period || period.status !== 'closed') throw conflict('NOT_CLOSED', 'This month is not closed');
  const cfg = await getSheetCfg();
  if (!cfg.url || !cfg.secret) throw conflict('SHEET_NOT_CONFIGURED', 'Chưa cấu hình Apps Script tạo sheet lương');
  if ((await readExport(b.month))?.status === 'running') throw conflict('SHEET_RUNNING', 'Đang tạo sheet, đợi hoàn tất');
  void exportPayrollSheets(b.month);
  res.json({ data: { month: b.month, status: 'running' } });
});

payrollRouter.get('/sheet-config', authorize('payroll.manage'), async (_req, res) => {
  const c = await getSheetCfg();
  res.json({ data: { url: c.url, folder_id: c.folderId } });
});

payrollRouter.put('/sheet-config', authorize('payroll.manage'), async (req, res) => {
  const b = z.object({ url: z.string().trim().max(400), folder: z.string().trim().max(300) }).parse(req.body);
  if (b.url && !SCRIPT_URL_RE.test(b.url)) throw badRequest('SHEET_URL_INVALID', 'Địa chỉ phải có dạng https://script.google.com/macros/s/.../exec');
  const folderId = folderIdOf(b.folder);
  if (!validFolderId(folderId)) throw badRequest('SHEET_FOLDER_INVALID', 'Thư mục Drive không hợp lệ, dán link thư mục hoặc mã thư mục');
  const c = await ensureSheetSecret();
  await saveSheetCfg({ ...c, url: b.url, folderId });
  await audit(req.auth!.userId, 'payroll.sheet_config_updated', { has_url: !!b.url }, req.ip);
  res.json({ data: { url: b.url, folder_id: folderId } });
});

payrollRouter.get('/sheet-script', authorize('payroll.manage'), async (_req, res) => {
  const c = await ensureSheetSecret();
  res.json({ data: { code: payrollSheetScriptCode(c.secret) } });
});

payrollRouter.post('/reopen', authorize('payroll.manage'), async (req, res) => {
  const b = z.object({ month }).parse(req.body);
  const existing = await prisma.payrollPeriod.findUnique({ where: { month: b.month } });
  if (!existing || existing.status !== 'closed') throw conflict('NOT_CLOSED', 'This month is not closed');
  await prisma.payrollPeriod.update({ where: { month: b.month }, data: { status: 'open', snapshot: undefined, closedAt: null, closedBy: null } });
  await audit(req.auth!.userId, 'payroll.period_reopened', { month: b.month }, req.ip);
  res.json({ data: { month: b.month, status: 'open', closed_at: null } });
});

payrollRouter.get('/periods', authorize('payroll.read'), async (_req, res) => {
  const rows = await prisma.payrollPeriod.findMany({ orderBy: { month: 'desc' }, select: { month: true, status: true, closedAt: true } });
  res.json({ data: rows.map((r) => ({ month: r.month, status: r.status, closed_at: r.closedAt?.toISOString() ?? null })) });
});

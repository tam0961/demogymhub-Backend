import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Request } from 'express';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import { config } from './config';
import { logger } from './lib/logger';
import { z } from 'zod';
import { prisma } from './lib/prisma';
import { redis, hit } from './lib/redis';
import { verifyPassword } from './lib/crypto';
import { HttpError, badRequest } from './lib/errors';
import { authenticate, authorize } from './middlewares/auth';
import { errorHandler, notFoundHandler } from './middlewares/error';
import { authRouter } from './modules/auth/routes';
import { membersRouter } from './modules/members/routes';
import { packagesRouter } from './modules/packages/routes';
import { adminRouter } from './modules/admin/routes';
import { canCheckin } from './modules/checkins/guard';
import { checkinsRouter } from './modules/checkins/routes';
import { contractsRouter } from './modules/contracts/routes';
import { contractTicketsRouter, ticketsRouter } from './modules/contracts/tickets';
import { paymentsRouter } from './modules/payments/routes';
import { publicRouter } from './modules/pt/public';
import { ipadPublicRouter, ipadRouter } from './modules/ipad/routes';
import { ptBotRouter, ptRouter } from './modules/pt/routes';
import { ptAppRouter } from './modules/ptapp/routes';
import { pushRouter } from './modules/push/routes';
import { reportsRouter } from './modules/reports/routes';
import { leadsInboxRouter } from './modules/leads/inbox';
import { leadsRouter } from './modules/leads/routes';
import { shiftsRouter } from './modules/shifts/routes';
import { sheetSyncRouter } from './modules/sheetsync/routes';
import { zaloOauthRouter, zaloRouter } from './modules/zalo/routes';
import { mkPublicRouter } from './modules/marketing/auto-routes';
import { marketingRouter, sheetsRouter } from './modules/marketing/routes';
import { printRouter } from './modules/printing/routes';
import { eventMailRouter } from './modules/events/mail';
import { attendancePublicRouter, attendanceRouter } from './modules/attendance/routes';
import { payrollRouter } from './modules/payroll/routes';
import { staffRouter } from './modules/staff/routes';
import { dayTicketsRouter } from './modules/daytickets/routes';
import { inbodyRouter } from './modules/inbody/routes';
import { mealPlanRouter } from './modules/mealplan/routes';
import { invoiceRouter } from './modules/invoice/routes';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      rawBody?: Buffer;
    }
  }
}

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(
    helmet({
      hsts: { maxAge: 31536000, includeSubDomains: true },
      contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );
  if (config.allowedOrigins.length) app.use(cors({ origin: config.allowedOrigins, credentials: true }));
  if (config.APP_ENV !== 'test') app.use(pinoHttp({ logger }));
  app.use('/api/members/:id/meal-plans/email', express.json({ limit: '1500kb' }));
  app.use('/api/settings/print-templates', express.json({ limit: '1500kb' }));
  app.use('/api/tickets/:id/email', express.json({ limit: '1500kb' }));
  app.use('/api/ipad/sessions/:token', express.json({ limit: '1500kb' }));
  app.use(
    express.json({
      limit: '300kb',
      verify: (req, _res, buf) => {
        (req as Request).rawBody = buf;
      },
    }),
  );
  app.use(cookieParser());

  app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

  app.use('/api/auth', authRouter);

  app.get('/api/me', authenticate, authorize('me.read'), async (req, res) => {
    const a = req.access!;
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.auth!.userId } });
    const branches = await prisma.branch.findMany({
      where: a.roles.includes('super_admin') || a.allBranches ? {} : { id: { in: a.branchIds } },
      orderBy: { code: 'asc' },
      select: { id: true, code: true, name: true },
    });
    const can_checkin = canCheckin(a);
    const checkin_branch = can_checkin && a.branchIds.length === 1 ? (branches.find((b) => b.id === a.branchIds[0]) ?? null) : null;
    res.json({
      data: { id: user.id, email: user.email, name: user.name, roles: a.roles, permissions: a.permissions, branches, can_checkin, checkin_branch, stats_locked: !!user.statsPasscodeHash },
    });
  });

  app.post('/api/me/stats-passcode/verify', authenticate, authorize('me.read'), async (req, res) => {
    const { passcode } = z.object({ passcode: z.string().regex(/^\d{6}$/) }).parse(req.body);
    const userId = req.auth!.userId;
    const key = `stats-pass:fail:${userId}`;
    const fails = Number((await redis.get(key)) ?? 0);
    if (fails >= 5) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Nhập sai quá nhiều lần, thử lại sau 15 phút');
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { statsPasscodeHash: true } });
    if (!user.statsPasscodeHash) return void res.json({ data: { ok: true } });
    if (!(await verifyPassword(user.statsPasscodeHash, passcode))) {
      await hit(key, 900);
      throw badRequest('PASSCODE_WRONG', 'Passcode không đúng');
    }
    await redis.del(key);
    res.json({ data: { ok: true } });
  });

  app.use('/api/members', inbodyRouter);
  app.use('/api/members', mealPlanRouter);
  app.use('/api/invoices', invoiceRouter);
  app.use('/api/members', membersRouter);
  app.use('/api/day-tickets', dayTicketsRouter);
  app.use('/api/packages', packagesRouter);
  app.use('/api/contracts', contractsRouter);
  app.use('/api/contracts', contractTicketsRouter);
  app.use('/api/tickets', ticketsRouter);
  app.use('/api/payments', paymentsRouter);
  app.use('/api/shifts', shiftsRouter);
  app.use('/api/checkins', checkinsRouter);
  app.use('/api/public/attendance', attendancePublicRouter);
  app.use('/api/public/ipad', ipadPublicRouter);
  app.use('/api/public', publicRouter);
  app.use('/api/ipad', ipadRouter);
  app.use('/api/pt/bot', ptBotRouter);
  app.use('/api/pt-app', ptAppRouter);
  app.use('/api/push', pushRouter);
  app.use('/api/pt', ptRouter);
  app.use('/api/reports', reportsRouter);
  app.use('/api/mk', mkPublicRouter);
  app.use('/api/leads', leadsInboxRouter);
  app.use('/api/leads', leadsRouter);
  app.use('/api/zalo/oauth', zaloOauthRouter);
  app.use('/api/zalo', zaloRouter);
  app.use('/api/sheetsync', sheetSyncRouter);
  app.use('/api/marketing', marketingRouter);
  app.use('/api/settings/sheets', sheetsRouter);
  app.use('/api/settings/print-templates', printRouter);
  app.use('/api/settings/event-mail', eventMailRouter);
  app.use('/api/attendance', attendanceRouter);
  app.use('/api/payroll', payrollRouter);
  app.use('/api/staff', staffRouter);
  app.use('/api', adminRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

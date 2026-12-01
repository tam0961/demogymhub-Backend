import { Router } from 'express';
import { z } from 'zod';
import { config } from '../../config';
import { pushEnabled, sendPush } from '../../lib/push';
import { prisma } from '../../lib/prisma';
import { authenticate } from '../../middlewares/auth';

export const pushRouter = Router();

pushRouter.use(authenticate);

const subSchema = z.object({
  endpoint: z.string().url().max(1000),
  keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
});

pushRouter.get('/key', (_req, res) => {
  res.json({ data: { enabled: pushEnabled(), public_key: pushEnabled() ? config.VAPID_PUBLIC_KEY : null } });
});

pushRouter.post('/subscribe', async (req, res) => {
  const b = subSchema.parse(req.body);
  const userId = req.auth!.userId;
  const userAgent = (req.get('user-agent') ?? '').slice(0, 300) || null;
  await prisma.pushSubscription.upsert({
    where: { endpoint: b.endpoint },
    create: { userId, endpoint: b.endpoint, p256dh: b.keys.p256dh, auth: b.keys.auth, userAgent },
    update: { userId, p256dh: b.keys.p256dh, auth: b.keys.auth, userAgent },
  });
  res.status(201).json({ data: { ok: true } });
});

pushRouter.post('/unsubscribe', async (req, res) => {
  const b = z.object({ endpoint: z.string().max(1000) }).parse(req.body);
  await prisma.pushSubscription.deleteMany({ where: { endpoint: b.endpoint, userId: req.auth!.userId } });
  res.json({ data: { ok: true } });
});

pushRouter.post('/test', async (req, res) => {
  const sent = await sendPush(req.auth!.userId, { title: 'GymHub', body: 'Thông báo thử nghiệm', url: '/pt-app' });
  res.json({ data: { sent } });
});

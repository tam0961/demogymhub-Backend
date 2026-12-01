import webpush from 'web-push';
import { config } from '../config';
import { logger } from './logger';
import { prisma } from './prisma';

export type PushPayload = { title: string; body: string; url?: string };

const enabled = !!(config.VAPID_PUBLIC_KEY && config.VAPID_PRIVATE_KEY);
if (enabled) webpush.setVapidDetails(config.VAPID_SUBJECT, config.VAPID_PUBLIC_KEY, config.VAPID_PRIVATE_KEY);

export const pushEnabled = () => enabled;

export async function sendPush(userId: string, payload: PushPayload): Promise<number> {
  if (!enabled) return 0;
  const subs = await prisma.pushSubscription.findMany({ where: { userId } });
  let sent = 0;
  await Promise.all(
    subs.map(async (s) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload));
        sent++;
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) await prisma.pushSubscription.delete({ where: { id: s.id } }).catch(() => undefined);
        else logger.warn({ err: e, code }, 'push send failed');
      }
    }),
  );
  return sent;
}

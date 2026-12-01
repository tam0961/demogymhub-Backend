import * as wp from 'web-push';
import { config } from '../config';
import { logger } from './logger';
import { prisma } from './prisma';

export const webpush: typeof wp = (wp as unknown as { default?: typeof wp }).default ?? wp;

export const transport = {
  send: (sub: wp.PushSubscription, body: string) => webpush.sendNotification(sub, body),
};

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
        await transport.send({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload));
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

export function notifyLead(assignedTo: string | null | undefined, lead: { name: string; phone: string }, actorId?: string) {
  if (!assignedTo || assignedTo === actorId) return;
  void sendPush(assignedTo, { title: 'Lead mới', body: `${lead.name} - ${lead.phone}`, url: '/pt-app' }).catch((e) => logger.warn({ err: e }, 'lead push failed'));
}

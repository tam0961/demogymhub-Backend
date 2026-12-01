import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { sendPush } from '../../lib/push';
import { redis } from '../../lib/redis';

const LEAD_MIN = 30;
const WINDOW_MIN = 10;

const hhmm = (d: Date) => d.toLocaleTimeString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', hour12: false });

async function once(key: string) {
  return (await redis.set(key, '1', 'EX', 6 * 3600, 'NX')) === 'OK';
}

export async function remindUpcoming(now = new Date()): Promise<number> {
  const from = new Date(now.getTime() + (LEAD_MIN - WINDOW_MIN) * 60000);
  const to = new Date(now.getTime() + LEAD_MIN * 60000);
  const [sessions, classes] = await Promise.all([
    prisma.ptSession.findMany({ where: { status: 'scheduled', startAt: { gt: from, lte: to } }, include: { member: { select: { name: true } } }, orderBy: { startAt: 'asc' } }),
    prisma.groupClass.findMany({ where: { status: 'scheduled', trainerId: { not: null }, startAt: { gt: from, lte: to } } }),
  ]);
  const slots = new Map<string, { trainerId: string; startAt: Date; names: string[] }>();
  for (const s of sessions) {
    const k = `${s.trainerId}:${s.startAt.getTime()}`;
    const slot = slots.get(k) ?? { trainerId: s.trainerId, startAt: s.startAt, names: [] };
    if (s.member?.name) slot.names.push(s.member.name);
    slots.set(k, slot);
  }
  let sent = 0;
  for (const [k, s] of slots) {
    if (!(await once(`push:remind:pt:${k}`))) continue;
    const who = s.names.length ? s.names.join(', ') : 'Buổi PT';
    sent += await sendPush(s.trainerId, { title: 'Sắp đến giờ PT', body: `${hhmm(s.startAt)} - ${who}`, url: '/pt-app' });
  }
  for (const c of classes) {
    if (!(await once(`push:remind:class:${c.id}`))) continue;
    sent += await sendPush(c.trainerId!, { title: 'Sắp đến giờ lớp', body: `${hhmm(c.startAt)} - ${c.title}`, url: '/pt-app' });
  }
  return sent;
}

export function startPushReminderJob() {
  const run = () => remindUpcoming().catch((e) => logger.error({ err: e }, 'push reminder job failed'));
  const timer = setInterval(run, 60_000);
  timer.unref();
  void run();
  return () => clearInterval(timer);
}

import { addDays, dateOnly, todayVN } from '../../lib/dates';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { sendPush } from '../../lib/push';
import { redis } from '../../lib/redis';

const LEAD_MIN = 30;
const WINDOW_MIN = 10;

const hhmm = (d: Date) => d.toLocaleTimeString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', hour12: false });

async function once(key: string, ttl = 6 * 3600) {
  return (await redis.set(key, '1', 'EX', ttl, 'NX')) === 'OK';
}

const vnParts = (now: Date) => {
  const vn = new Date(now.getTime() + 7 * 3600000);
  return { dow: vn.getUTCDay(), hour: vn.getUTCHours() };
};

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

export async function remindGroupSignup(now = new Date()): Promise<number> {
  const { dow, hour } = vnParts(now);
  if (dow !== 6 || hour !== 20) return 0;
  if (!(await once(`push:remind:signup:${todayVN(now)}`, 24 * 3600))) return 0;
  const pts = await prisma.user.findMany({ where: { status: 'active', userRoles: { some: { role: { key: 'trainer' } } } }, select: { id: true } });
  let sent = 0;
  for (const u of pts) sent += await sendPush(u.id, { title: 'Đăng ký lớp nhóm', body: 'Nhớ đăng ký lịch lớp nhóm cho tuần tới', url: '/pt-app' });
  return sent;
}

export async function remindPaymentDue(now = new Date()): Promise<number> {
  const { hour } = vnParts(now);
  if (hour !== 9) return 0;
  const today = todayVN(now);
  if (!(await once(`push:remind:paydue:${today}`, 24 * 3600))) return 0;
  const due = dateOnly(today);
  const list = await prisma.contract.findMany({
    where: { status: { in: ['active', 'signed'] }, paymentDueDate: { gte: due, lte: addDays(due, 1) } },
    include: { member: { select: { name: true } } },
  });
  const byUser = new Map<string, string[]>();
  for (const c of list) {
    const to = c.saleUserId ?? c.ptUserId;
    if (!to || c.totalAmount - c.paidAmount <= 0) continue;
    const day = c.paymentDueDate!.getTime() === due.getTime() ? 'hôm nay' : 'ngày mai';
    byUser.set(to, [...(byUser.get(to) ?? []), `${c.member.name} (${day})`]);
  }
  let sent = 0;
  for (const [id, names] of byUser) {
    const body = names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')} và ${names.length - 3} khách khác`;
    sent += await sendPush(id, { title: 'Khách đến hạn thanh toán', body, url: '/pt-app' });
  }
  return sent;
}

export function startPushReminderJob() {
  const run = () => Promise.all([remindUpcoming(), remindGroupSignup(), remindPaymentDue()]).catch((e) => logger.error({ err: e }, 'push reminder job failed'));
  const timer = setInterval(run, 60_000);
  timer.unref();
  void run();
  return () => clearInterval(timer);
}

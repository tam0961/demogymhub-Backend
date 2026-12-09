import { addDays, dateOnly, todayVN } from '../../lib/dates';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { queueDeleteJobs } from './face-queue';
import { memberDeviceValidTo } from './valid-to';

export const PURGE_AFTER_MONTHS = 6;
const BATCH = 50;

/** Members whose device expiry passed more than 6 months ago are removed from the device so its memory never fills up; they must send a new face photo to come back. */
export async function purgeStaleFaces(): Promise<number> {
  const limit = dateOnly(todayVN());
  limit.setUTCMonth(limit.getUTCMonth() - PURGE_AFTER_MONTHS);
  const cand = await prisma.member.findMany({
    where: { faceId: { not: null }, contracts: { some: {} }, NOT: { contracts: { some: { status: { in: ['active', 'frozen'] }, OR: [{ endDate: null }, { endDate: { gte: limit } }] } } } },
    select: { id: true },
    take: 2000,
  });
  const retryAfter = addDays(new Date(), -1);
  let queued = 0;
  for (const m of cand) {
    if (queued >= BATCH) break;
    const to = await memberDeviceValidTo(m.id);
    if (!to || new Date(to) >= limit) continue;
    const prior = await prisma.faceJob.findFirst({
      where: { memberId: m.id, kind: 'delete', OR: [{ status: { in: ['pending', 'claimed', 'done'] } }, { createdAt: { gte: retryAfter } }] },
      select: { id: true },
    });
    if (prior) continue;
    queued += await queueDeleteJobs(m.id, null, undefined, 'expired_over_6_months', to);
  }
  return queued;
}

export function startFacePurgeJob(everyMs = 6 * 3600_000) {
  const run = () => purgeStaleFaces().catch((e) => logger.error({ err: e }, 'purgeStaleFaces failed'));
  setTimeout(() => void run(), 60_000).unref();
  const t = setInterval(run, everyMs);
  t.unref();
  return t;
}

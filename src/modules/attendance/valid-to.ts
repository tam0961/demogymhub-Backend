import { addDays } from '../../lib/dates';
import { prisma } from '../../lib/prisma';

export const OVERDUE_BLOCK_DAYS = 1;

/** Device expiry (YYYY-MM-DD): the farthest contract end date, cut short at the payment due date, so the door stays shut from the first overdue day. */
export async function memberDeviceValidTo(memberId: string): Promise<string | null> {
  const cs = await prisma.contract.findMany({
    where: { memberId, status: { in: ['active', 'frozen', 'expired', 'cancelled'] } },
    select: { status: true, updatedAt: true, endDate: true, totalAmount: true, paidAmount: true, paymentDueDate: true },
  });
  let end: Date | null = null;
  let cut: Date | null = null;
  for (const c of cs) {
    if (c.status === 'cancelled') {
      const cancelDay = new Date(new Date(c.updatedAt.getTime() + 7 * 3600_000).toISOString().slice(0, 10));
      const e = c.endDate && c.endDate < cancelDay ? c.endDate : cancelDay;
      if (!end || e > end) end = e;
      continue;
    }
    if (c.status !== 'expired' && c.endDate && (!end || c.endDate > end)) end = c.endDate;
    if (c.paymentDueDate && c.paidAmount < c.totalAmount) {
      const d = addDays(c.paymentDueDate, OVERDUE_BLOCK_DAYS - 1);
      if (!cut || d < cut) cut = d;
    }
  }
  const v = end && cut ? (cut < end ? cut : end) : end ?? cut;
  return v ? v.toISOString().slice(0, 10) : null;
}

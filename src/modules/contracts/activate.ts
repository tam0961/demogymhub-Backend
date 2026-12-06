import { audit } from '../../lib/audit';
import { addDays, dateOnly, todayVN } from '../../lib/dates';
import { conflict } from '../../lib/errors';
import { prisma } from '../../lib/prisma';
import { notifyContract } from '../zalo/service';
import { mailContractActivated } from '../events/mail';
import { queueValidityJobs } from '../attendance/face-queue';
import { PAY_TERM_DAYS, addEvent, contractToApi, lockContract, syncMemberStatus } from './service';

const invalid = (c: { status: string }, action: string) =>
  conflict('INVALID_STATE', `Cannot ${action} a contract in status ${c.status}`);

export async function activateContract(id: string, userId: string | null, ip: string | undefined, b: { start_date?: string; allow_debt: boolean }) {
  const cur = await prisma.contract.findUniqueOrThrow({ where: { id } });
  const c = await prisma.$transaction(async (tx) => {
    await lockContract(tx, id);
    const f = await tx.contract.findUniqueOrThrow({ where: { id } });
    if (f.status !== 'signed') throw invalid(f, 'activate');
    if (f.paidAmount < f.totalAmount && !b.allow_debt) {
      throw conflict('PAYMENT_REQUIRED', `Contract is not fully paid (${f.paidAmount}/${f.totalAmount})`);
    }
    const start = b.start_date ? dateOnly(b.start_date) : (f.startDate ?? dateOnly(todayVN()));
    const end = f.durationDays ? addDays(start, f.durationDays) : null;
    const u = await tx.contract.update({
      where: { id },
      data: { status: 'active', startDate: start, endDate: end, activatedAt: new Date(), ...(f.paidAmount < f.totalAmount && !f.paymentDueDate && { paymentDueDate: addDays(start, PAY_TERM_DAYS) }) },
      include: { member: true, package: true },
    });
    await addEvent(tx, id, 'activated', userId, b.allow_debt && f.paidAmount < f.totalAmount ? 'activated with debt' : null, {
      status: { from: 'signed', to: 'active' },
      start_date: start.toISOString().slice(0, 10),
      end_date: end ? end.toISOString().slice(0, 10) : null,
      paid_amount: f.paidAmount,
      total_amount: f.totalAmount,
      allow_debt: b.allow_debt,
    });
    const kids = await tx.contract.findMany({ where: { bundleOfId: id, status: 'signed' } });
    for (const k of kids) {
      await lockContract(tx, k.id);
      const prev = await tx.contract.findFirst({
        where: { memberId: f.memberId, id: { not: k.id }, status: 'active', package: { category: 'member' }, endDate: { gte: start } },
        orderBy: { endDate: 'desc' },
      });
      const kStart = prev?.endDate ? addDays(prev.endDate, 1) : start;
      const kEnd = k.durationDays ? addDays(kStart, k.durationDays) : null;
      await tx.contract.update({
        where: { id: k.id },
        data: { status: 'active', startDate: kStart, endDate: kEnd, activatedAt: new Date(), renewedFromId: k.renewedFromId ?? prev?.id ?? null },
      });
      await addEvent(tx, k.id, 'activated', userId, 'bundle', {
        status: { from: 'signed', to: 'active' },
        start_date: kStart.toISOString().slice(0, 10),
        end_date: kEnd ? kEnd.toISOString().slice(0, 10) : null,
        bundle_of: id,
        extends_contract_id: prev?.id ?? null,
      });
    }
    await syncMemberStatus(tx, f.memberId);
    return u;
  });
  await audit(userId, 'contract.activated', { contract_id: cur.id, code: cur.code, allow_debt: b.allow_debt }, ip, cur.id);
  void notifyContract(cur.id);
  void mailContractActivated(cur.id);
  void queueValidityJobs(cur.memberId, userId, ip);
  return contractToApi(c);
}

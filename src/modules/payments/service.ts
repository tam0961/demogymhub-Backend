import crypto from 'crypto';
import type { Payment } from '@prisma/client';
import { audit } from '../../lib/audit';
import { conflict } from '../../lib/errors';
import { prisma } from '../../lib/prisma';
import { addEvent, lockContract, recalcPaid, type Tx } from '../contracts/service';
import { todayVN } from '../../lib/dates';
import { activateContract } from '../contracts/activate';

export const newRef = () => `GH${crypto.randomBytes(5).toString('hex').toUpperCase()}`;

/** Receipt code: PT + yy + mm + 4-digit running number per month; later installments of the same contract keep the base and add -2, -3; a first partial payment gets -1. */
export async function nextPaymentRef(tx: Tx, contractId: string | null, amount: number): Promise<string> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('payment-ref'))`;
  let installment: number | null = null;
  let base: string | null = null;
  if (contractId) {
    const [c, existing] = await Promise.all([
      tx.contract.findUnique({ where: { id: contractId }, select: { totalAmount: true, paidAmount: true } }),
      tx.payment.findMany({ where: { contractId }, select: { ref: true } }),
    ]);
    const coded = existing.map((p) => /^(PT\d{8})(?:-(\d+))?$/.exec(p.ref)).filter((m): m is RegExpExecArray => !!m);
    if (coded.length) {
      base = coded[0][1];
      installment = Math.max(...coded.map((m) => Number(m[2] ?? 0))) + 1;
    } else if (existing.length) {
      installment = existing.length + 1;
    } else if (c && amount < c.totalAmount - c.paidAmount) {
      installment = 1;
    }
  }
  if (!base) {
    const t = todayVN();
    const prefix = `PT${t.slice(2, 4)}${t.slice(5, 7)}`;
    const r = await tx.$queryRawUnsafe<{ n: number }[]>(
      `SELECT COALESCE(MAX(SUBSTRING(ref FROM 7 FOR 4)::int), 0) AS n FROM payments WHERE ref ~ '^${prefix}[0-9]{4}(-[0-9]+)?$'`,
    );
    base = `${prefix}${String(Number(r[0].n) + 1).padStart(4, '0')}`;
  }
  return installment ? `${base}-${installment}` : base;
}

export async function confirmPayment(paymentId: string, byUser: string | null, source: 'manual' | 'webhook', ip?: string) {
  const first = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
  const contractId = first.contractId;
  if (contractId === null) throw conflict('RETAIL_PAYMENT', 'Giao dịch vé lẻ không có hợp đồng');
  const result = await prisma.$transaction(async (tx) => {
    await lockContract(tx, contractId);
    const p = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
    if (p.status === 'confirmed') return { payment: p, replay: true };
    if (p.status !== 'pending') throw conflict('INVALID_STATE', `Cannot confirm a payment in status ${p.status}`);
    const c = await tx.contract.findUniqueOrThrow({ where: { id: contractId } });
    if (['cancelled', 'expired'].includes(c.status)) throw conflict('INVALID_STATE', `Contract is ${c.status}`);
    if (c.paidAmount + p.amount > c.totalAmount) throw conflict('AMOUNT_EXCEEDS_DEBT', 'Confirming would overpay the contract');
    const r = await tx.payment.updateMany({
      where: { id: p.id, status: 'pending' },
      data: { status: 'confirmed', confirmedAt: new Date(), confirmedBy: byUser },
    });
    const fresh = await tx.payment.findUniqueOrThrow({ where: { id: p.id } });
    if (!r.count) return { payment: fresh, replay: true };
    const paid = await recalcPaid(tx, contractId, true);
    await addEvent(tx, contractId, 'payment_confirmed', byUser, source, { payment_id: p.id, amount: p.amount, method: p.method, paid_amount: paid });
    return { payment: fresh, replay: false };
  });
  if (!result.replay) {
    const after = await prisma.contract.findUnique({ where: { id: contractId }, select: { status: true, paidAmount: true, totalAmount: true } });
    if (after?.status === 'signed' && after.paidAmount >= after.totalAmount) {
      await activateContract(contractId, byUser, ip, { allow_debt: false }).catch(() => undefined);
    }
    await audit(byUser, source === 'webhook' ? 'payment.webhook_confirmed' : 'payment.confirmed', {
      payment_id: paymentId,
      ref: first.ref,
      amount: first.amount,
    }, ip, paymentId);
  }
  return result;
}

export type { Payment };

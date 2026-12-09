import { Prisma } from '@prisma/client';
import { audit } from '../../lib/audit';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { normPhone } from '../../lib/search';

export async function markLeadsWon(member: { id: string; phone: string; branchId: string }, userId: string | null, contractId: string) {
  try {
    const n = normPhone(member.phone);
    if (n.length < 9) return;
    const variants = [...new Set([n, n.startsWith('0') ? `84${n.slice(1)}` : n, n.startsWith('0') ? n.slice(1) : n])];
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM leads
      WHERE status <> 'converted' AND branch_id = ${member.branchId}::uuid
        AND regexp_replace(phone, '\D', '', 'g') IN (${Prisma.join(variants)})`;
    for (const r of rows) {
      await prisma.lead.update({ where: { id: r.id }, data: { status: 'converted', memberId: member.id, callResponse: 'Đã chốt' } });
      await audit(userId, 'lead.auto_converted', { member_id: member.id, contract_id: contractId }, undefined, r.id);
    }
  } catch (e) {
    logger.warn({ err: e }, 'lead auto-convert failed');
  }
}

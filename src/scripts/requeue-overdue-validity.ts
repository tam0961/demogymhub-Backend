import { prisma } from '../lib/prisma';
import { audit } from '../lib/audit';
import { queueValidityJobs } from '../modules/attendance/face-queue';

async function main() {
  const rows = await prisma.contract.findMany({
    where: { status: { in: ['active', 'frozen', 'expired'] }, paymentDueDate: { not: null }, member: { faceId: { not: null } } },
    select: { memberId: true, totalAmount: true, paidAmount: true },
  });
  const ids = [...new Set(rows.filter((c) => c.paidAmount < c.totalAmount).map((c) => c.memberId))];
  let queued = 0;
  for (const id of ids) queued += await queueValidityJobs(id, null, undefined, 'overdue_cutoff_backfill');
  await audit(null, 'face.validity_backfill', { members: ids.length, jobs: queued, reason: 'overdue_cutoff_backfill' });
  console.log(`members=${ids.length} jobs=${queued}`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());

import { audit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { deviceEmpNo } from './routes';

/** Queue the member's photo for every attendance device of their branch. Never throws: saving the photo must not fail because of the device. */
export async function queueFaceJobs(member: { id: string; code: string; branchId: string; faceId: string | null }, userId: string, ip?: string): Promise<number> {
  try {
    const devices = await prisma.staffDevice.findMany({ where: { branchId: member.branchId }, select: { id: true } });
    if (!devices.length) return 0;
    if (!member.faceId) {
      const emp = deviceEmpNo(member.code, null);
      const taken = await prisma.member.findFirst({ where: { faceId: emp, id: { not: member.id } }, select: { id: true } });
      if (taken) return 0;
      await prisma.member.update({ where: { id: member.id }, data: { faceId: emp } });
    }
    await prisma.faceJob.updateMany({ where: { memberId: member.id, status: { in: ['pending', 'claimed'] } }, data: { status: 'failed', message: 'Replaced by a newer request', finishedAt: new Date() } });
    await Promise.all(devices.map((d) => prisma.faceJob.create({ data: { deviceId: d.id, memberId: member.id, createdBy: userId } })));
    await audit(userId, 'face.enroll_requested', { member_id: member.id, auto: true, devices: devices.length }, ip, member.id);
    return devices.length;
  } catch {
    return 0;
  }
}

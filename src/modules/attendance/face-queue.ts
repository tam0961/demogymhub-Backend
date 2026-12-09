import { audit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { nextFaceId } from './routes';
import { memberDeviceValidTo } from './valid-to';

/** Queue the member's photo for every attendance device of their branch. Never throws: saving the photo must not fail because of the device. */
export async function queueFaceJobs(member: { id: string; code: string; branchId: string; faceId: string | null }, userId: string, ip?: string): Promise<number> {
  try {
    const devices = await prisma.staffDevice.findMany({ where: { branchId: member.branchId }, select: { id: true } });
    if (!devices.length) return 0;
    if (!member.faceId) {
      const emp = await nextFaceId(member.id);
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

/** After a contract is activated: a member who already has a face id gets the new farthest end date pushed to the devices of their branch. */
export async function queueValidityJobs(memberId: string, userId: string | null, ip?: string, reason = 'contract_activated'): Promise<number> {
  try {
    const m = await prisma.member.findUnique({ where: { id: memberId }, select: { id: true, branchId: true, faceId: true } });
    if (!m?.faceId) return 0;
    const devices = await prisma.staffDevice.findMany({ where: { branchId: m.branchId }, select: { id: true } });
    if (!devices.length) return 0;
    await prisma.faceJob.updateMany({ where: { memberId: m.id, kind: 'validity', status: { in: ['pending', 'claimed'] } }, data: { status: 'failed', message: 'Replaced by a newer request', finishedAt: new Date() } });
    await Promise.all(devices.map((d) => prisma.faceJob.create({ data: { deviceId: d.id, memberId: m.id, kind: 'validity', createdBy: userId } })));
    await audit(userId, 'face.validity_requested', { member_id: m.id, devices: devices.length, reason, valid_to: await memberDeviceValidTo(m.id) }, ip, m.id);
    return devices.length;
  } catch {
    return 0;
  }
}

/** Remove the member (and the face) from the devices of their branch. */
export async function queueDeleteJobs(memberId: string, userId: string | null, ip?: string, reason = 'contract_deleted', validTo?: string): Promise<number> {
  try {
    const m = await prisma.member.findUnique({ where: { id: memberId }, select: { id: true, branchId: true, faceId: true } });
    if (!m?.faceId) return 0;
    const devices = await prisma.staffDevice.findMany({ where: { branchId: m.branchId }, select: { id: true } });
    if (!devices.length) return 0;
    await prisma.faceJob.updateMany({ where: { memberId: m.id, status: { in: ['pending', 'claimed'] } }, data: { status: 'failed', message: 'Replaced by a newer request', finishedAt: new Date() } });
    await Promise.all(devices.map((d) => prisma.faceJob.create({ data: { deviceId: d.id, memberId: m.id, kind: 'delete', createdBy: userId } })));
    await audit(userId, 'face.delete_requested', { member_id: m.id, devices: devices.length, reason, valid_to: validTo ?? null }, ip, m.id);
    return devices.length;
  } catch {
    return 0;
  }
}

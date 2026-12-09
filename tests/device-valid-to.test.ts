import { beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../src/lib/prisma';
import { addDays, dateOnly, todayVN } from '../src/lib/dates';
import { memberDeviceValidTo } from '../src/modules/attendance/valid-to';

const sfx = Date.now().toString(36);
let branchId = '';
let pkgId = '';
const day = (n: number) => addDays(dateOnly(todayVN()), n);
const iso = (d: Date) => d.toISOString().slice(0, 10);

const member = async (tag: string) =>
  (await prisma.member.create({ data: { code: `DV${tag}${sfx}`, name: 'DV', phone: `07${(tag + sfx).replace(/\D/g, '').padEnd(8, '3').slice(0, 8)}`, branchId, faceId: `DV${tag}${sfx}` } })).id;
const contract = (memberId: string, o: { end: number; total?: number; paid?: number; due?: number; status?: 'active' | 'expired' | 'cancelled' }) =>
  prisma.contract.create({
    data: {
      code: `DVC${Math.random().toString(36).slice(2, 9)}`,
      memberId, branchId, packageId: pkgId, status: o.status ?? 'active',
      startDate: day(-30), endDate: day(o.end), totalAmount: o.total ?? 1000, paidAmount: o.paid ?? 1000,
      paymentDueDate: o.due == null ? null : day(o.due),
    },
  });

beforeAll(async () => {
  branchId = (await prisma.branch.create({ data: { code: `dv${sfx}`, name: 'DV' } })).id;
  pkgId = (await prisma.package.create({ data: { name: `DV ${sfx}`, type: 'month', durationDays: 30, price: 1000, branchId } })).id;
});

describe('device valid-to follows payment due date', () => {
  it('fully paid: contract end date', async () => {
    const m = await member('a');
    await contract(m, { end: 20 });
    expect(await memberDeviceValidTo(m)).toBe(iso(day(20)));
  });
  it('unpaid: due date itself, before the contract end', async () => {
    const m = await member('b');
    await contract(m, { end: 30, paid: 500, due: 5 });
    expect(await memberDeviceValidTo(m)).toBe(iso(day(5)));
  });
  it('contract ends before the cut-off: end date wins', async () => {
    const m = await member('c');
    await contract(m, { end: 3, paid: 0, due: 10 });
    expect(await memberDeviceValidTo(m)).toBe(iso(day(3)));
  });
  it('overdue already: date in the past', async () => {
    const m = await member('d');
    await contract(m, { end: 30, paid: 0, due: -10 });
    expect(await memberDeviceValidTo(m)).toBe(iso(day(-10)));
  });
  it('cancelled: the cancel date (today), not the old end date', async () => {
    const m = await member('f');
    await contract(m, { end: 40, status: 'cancelled' });
    expect(await memberDeviceValidTo(m)).toBe(iso(day(0)));
  });
  it('no contracts: null', async () => {
    expect(await memberDeviceValidTo(await member('e'))).toBeNull();
  });
});

describe('stale face purge', () => {
  it('expired contract still gives its end date as the expiry', async () => {
    const m = await member('g');
    await contract(m, { end: -200, status: 'expired' });
    expect(await memberDeviceValidTo(m)).toBe(iso(day(-200)));
  });
});

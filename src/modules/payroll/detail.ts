import type { PackageCategory } from '@prisma/client';
import { vnDayOf } from '../../lib/dates';
import { prisma } from '../../lib/prisma';
import type { PayrollRow } from './calc';
import { contribution, getPayrollSettings, inRangeWhere, monthRange } from './service';

const PT_CATEGORIES: PackageCategory[] = ['pt_1on1', 'pt_1on2'];

export interface SaleLine {
  kind: 'member' | 'pt';
  date: string;
  contract_code: string;
  member_name: string;
  package_name: string;
  amount: number;
}

export interface SessionLine {
  contract_code: string;
  member_name: string;
  package_name: string;
  package_kind: '1:1' | '1:2';
  sessions: number;
  unit_price: number;
  amount: number;
}

export interface StaffSheet {
  user_id: string;
  name: string;
  month: string;
  summary: PayrollRow;
  sales: SaleLine[];
  gym_member_total: number | null;
  sessions: SessionLine[];
  class_rate: number;
}

const add = (m: Map<string, number>, k: string, v: number) => m.set(k, (m.get(k) ?? 0) + v);

/** Itemised sheet data for every payroll row: the payments that earn commission and the 1-1 / 1:2 sessions taught in the month. */
export async function computeStaffSheets(month: string, rows: PayrollRow[], sessionPayByKey: Map<string, number>): Promise<StaffSheet[]> {
  const { from, to } = monthRange(month);
  const settings = await getPayrollSettings();
  const marketingIds = new Set(rows.filter((r) => r.position === 'marketing').map((r) => r.user_id));

  const pays = await prisma.payment.findMany({
    where: inRangeWhere(from, to),
    orderBy: { confirmedAt: 'asc' },
    select: {
      amount: true,
      status: true,
      confirmedAt: true,
      refundedAt: true,
      contract: { select: { code: true, saleUserId: true, ptUserId: true, packageName: true, member: { select: { name: true } }, package: { select: { name: true, category: true } } } },
    },
  });
  const salesByUser = new Map<string, SaleLine[]>();
  let gymMemberTotal = 0;
  const push = (userId: string, line: SaleLine) => salesByUser.set(userId, [...(salesByUser.get(userId) ?? []), line]);
  for (const p of pays) {
    const v = contribution(p, from, to);
    const c = p.contract;
    if (!v || !c) continue;
    const cat = c.package.category;
    const base = { date: vnDayOf(p.confirmedAt ?? p.refundedAt ?? from), contract_code: c.code, member_name: c.member.name, package_name: c.packageName ?? c.package.name, amount: v };
    if (cat === 'pt_group') gymMemberTotal += v;
    else if (cat === 'member') {
      gymMemberTotal += v;
      if (c.saleUserId) push(c.saleUserId, { kind: 'member', ...base });
    } else if (PT_CATEGORIES.includes(cat)) {
      const attr = c.ptUserId ?? (c.saleUserId && marketingIds.has(c.saleUserId) ? c.saleUserId : null);
      if (attr) push(attr, { kind: 'pt', ...base });
    }
  }

  const sessions = await prisma.ptSession.findMany({
    where: {
      status: 'completed',
      contractId: { not: null },
      OR: [{ completedAt: { gte: from, lt: to } }, { completedAt: null, startAt: { gte: from, lt: to } }],
    },
    select: { trainerId: true, contract: { select: { id: true, code: true, sessionsTotal: true, packageName: true, member: { select: { name: true } }, package: { select: { name: true, category: true } } } } },
  });
  const counts = new Map<string, number>();
  const info = new Map<string, NonNullable<(typeof sessions)[number]['contract']>>();
  for (const s of sessions) {
    const c = s.contract;
    if (!c || !PT_CATEGORIES.includes(c.package.category) || !c.sessionsTotal || c.sessionsTotal <= 0) continue;
    add(counts, `${s.trainerId}|${c.id}`, 1);
    info.set(c.id, c);
  }
  const sessionsByUser = new Map<string, SessionLine[]>();
  for (const [key, n] of counts) {
    const [trainerId, cid] = key.split('|');
    const c = info.get(cid)!;
    const amount = Math.round(sessionPayByKey.get(key) ?? 0);
    const line: SessionLine = {
      contract_code: c.code,
      member_name: c.member.name,
      package_name: c.packageName ?? c.package.name,
      package_kind: c.package.category === 'pt_1on2' ? '1:2' : '1:1',
      sessions: n,
      unit_price: Math.round(amount / n),
      amount,
    };
    sessionsByUser.set(trainerId, [...(sessionsByUser.get(trainerId) ?? []), line]);
  }

  return rows.map((r) => {
    const isPt = r.position === 'pt_fulltime' || r.position === 'pt_parttime';
    const earnsMember = isPt || r.position === 'marketing' || r.position === 'sale';
    const earnsPt = isPt || r.position === 'marketing';
    return {
      user_id: r.user_id,
      name: r.name,
      month,
      summary: r,
      sales: (salesByUser.get(r.user_id) ?? []).filter((l) => (l.kind === 'member' ? earnsMember : earnsPt)),
      gym_member_total: r.position === 'marketing' ? gymMemberTotal : null,
      sessions: isPt ? (sessionsByUser.get(r.user_id) ?? []).sort((a, b) => a.member_name.localeCompare(b.member_name, 'vi')) : [],
      class_rate: settings.classRate,
    };
  });
}

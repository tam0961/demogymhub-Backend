import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/lib/prisma';
import { DEFAULT_SETTINGS, computeRow, flatRate, marginal } from '../src/modules/payroll/calc';
import { app, makeUser, tokenFor } from './helpers';

const sfx = Date.now().toString(36);
const MONTH = '2031-05';
const at = (day: number) => new Date(`2031-05-${String(day).padStart(2, '0')}T10:00:00+07:00`);
let seq = 0;
let owner = '';
let recep = '';
let BR = '';
const ids: Record<string, string> = {};
let memberPkg = '';
let ptPkg = '';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function member() {
  seq += 1;
  const n = `${sfx}${seq}`;
  return prisma.member.create({ data: { code: `PY${n}`, name: `PM ${n}`, phone: `p${n}`, branchId: BR } });
}

async function contract(o: { pkg: string; sale?: string; pt?: string; total: number; sessions?: number; created?: Date }) {
  seq += 1;
  const m = await member();
  return prisma.contract.create({
    data: {
      code: `PC${sfx}${seq}`,
      memberId: m.id,
      packageId: o.pkg,
      branchId: BR,
      status: 'active',
      totalAmount: o.total,
      paidAmount: o.total,
      sessionsTotal: o.sessions ?? null,
      sessionsLeft: o.sessions ?? null,
      saleUserId: o.sale ?? null,
      ptUserId: o.pt ?? null,
      createdAt: o.created ?? at(2),
    },
  });
}

async function pay(contractId: string, amount: number, day = 10, extra: { status?: 'confirmed' | 'refunded'; refundedDay?: number } = {}) {
  seq += 1;
  return prisma.payment.create({
    data: {
      contractId,
      branchId: BR,
      method: 'cash',
      amount,
      status: extra.status ?? 'confirmed',
      ref: `PR${sfx}${seq}`,
      confirmedAt: at(day),
      refundedAt: extra.refundedDay ? at(extra.refundedDay) : null,
    },
  });
}

async function session(trainer: string, contractId: string, memberId: string, day: number) {
  return prisma.ptSession.create({
    data: { branchId: BR, trainerId: trainer, memberId, contractId, startAt: at(day), endAt: new Date(at(day).getTime() + 3600000), status: 'completed', completedAt: at(day) },
  });
}

const profile = (userId: string, body: object) => request(app).put(`/api/payroll/profiles/${userId}`).set(auth(owner)).send(body);
const row = async (key: string) => {
  const r = await request(app).get('/api/payroll/preview').query({ month: MONTH }).set(auth(owner));
  expect(r.status).toBe(200);
  return (r.body.data.rows as Record<string, number | string | boolean>[]).find((x) => x.user_id === ids[key])!;
};

describe('payroll calculation (pure)', () => {
  it('Bang 1 is marginal by slice', () => {
    expect(marginal(10_000_000, DEFAULT_SETTINGS.memberTiers)).toBe(150_000);
    expect(marginal(19_000_000, DEFAULT_SETTINGS.memberTiers)).toBe(325_000);
    expect(marginal(40_000_000, DEFAULT_SETTINGS.memberTiers)).toBe(1_050_000);
    expect(marginal(0, DEFAULT_SETTINGS.memberTiers)).toBe(0);
  });

  it('Bang 4 is marginal by slice', () => {
    expect(marginal(100_000_000, DEFAULT_SETTINGS.marketingTiers)).toBe(1_500_000);
    expect(marginal(200_000_000, DEFAULT_SETTINGS.marketingTiers)).toBe(4_275_000);
  });

  it('Bang 2 uses one rate for the whole month with exclusive upper bounds', () => {
    const t = DEFAULT_SETTINGS.ptTiers;
    expect([flatRate(0, t), flatRate(29_999_999, t), flatRate(30_000_000, t), flatRate(49_999_999, t), flatRate(50_000_000, t), flatRate(64_999_999, t), flatRate(65_000_000, t), flatRate(90_000_000, t)]).toEqual([0, 25, 27, 27, 30, 30, 35, 35]);
  });

  it('golden cases shared with the admin simulator (apps/admin/src/test/payroll.test.ts)', () => {
    const run = (position: 'pt_fulltime' | 'pt_parttime' | 'marketing', c: { base: number; member: number; gym: number; pt: number; total: number; taught: number; classes: number; penalty: number }) => {
      const fund = (flatRate(c.pt, DEFAULT_SETTINGS.ptTiers) / 100) * c.pt;
      const sessionPay = position === 'marketing' || c.total <= 0 ? 0 : Math.round(((DEFAULT_SETTINGS.ptSessionShare * fund) / c.total) * c.taught);
      const taxMode = position === 'pt_parttime' ? 'flat10' : 'progressive';
      return computeRow({ userId: 'u', name: 'U', profile: { position, baseSalary: c.base, hasInsurance: position !== 'pt_parttime', taxMode, dependents: 0 }, memberSales: c.member, gymMemberTotal: c.gym, ptSales: c.pt, ptSessionPay: sessionPay, ptSessionsTaught: c.taught, groupClasses: c.classes, penalty: c.penalty, adjustment: 0 }, DEFAULT_SETTINGS);
    };
    const a = run('pt_fulltime', { base: 5_500_000, member: 20_000_000, gym: 0, pt: 35_000_000, total: 10, taught: 4, classes: 3, penalty: 100_000 });
    expect([a.gross, a.insurance, a.tax, a.net]).toEqual([12_198_000, 577_500, 0, 11_520_500]);
    const b = run('pt_parttime', { base: 3_000_000, member: 4_000_000, gym: 0, pt: 20_000_000, total: 8, taught: 6, classes: 5, penalty: 0 });
    expect([b.gross, b.insurance, b.tax, b.net]).toEqual([7_810_000, 0, 781_000, 7_029_000]);
    const c = run('marketing', { base: 8_000_000, member: 31_000_000, gym: 200_000_000, pt: 5_000_000, total: 0, taught: 0, classes: 0, penalty: 50_000 });
    expect([c.gross, c.insurance, c.tax, c.net]).toEqual([13_460_000, 577_500, 0, 12_832_500]);
  });

  it('progressive mode without brackets deducts the fixed tax amount', () => {
    const s = { ...DEFAULT_SETTINGS, fixedTax: 300_000 };
    const r = computeRow({ userId: 'u', name: 'U', profile: { position: 'pt_fulltime', baseSalary: 5_500_000, hasInsurance: true, taxMode: 'progressive', dependents: 0 }, memberSales: 0, gymMemberTotal: 0, ptSales: 0, ptSessionPay: 0, ptSessionsTaught: 0, groupClasses: 0, penalty: 0, adjustment: 0 }, s);
    expect(r.insurance).toBe(577_500);
    expect(r.tax).toBe(300_000);
    expect(r.net).toBe(5_500_000 - 577_500 - 300_000);
  });

  it('progressive tax uses the configured brackets and deductions', () => {
    const s = { ...DEFAULT_SETTINGS, taxBrackets: [{ upTo: 5_000_000, rate: 5 }, { upTo: null, rate: 10 }], personalDeduction: 2_000_000, dependentDeduction: 1_000_000 };
    const r = computeRow({ userId: 'u', name: 'U', profile: { position: 'pt_fulltime', baseSalary: 10_000_000, hasInsurance: false, taxMode: 'progressive', dependents: 1 }, memberSales: 0, gymMemberTotal: 0, ptSales: 0, ptSessionPay: 0, ptSessionsTaught: 0, groupClasses: 0, penalty: 0, adjustment: 0 }, s);
    expect(r.tax).toBe(450_000);
    expect(r.tax_pending).toBe(false);
  });
});

describe('payroll API', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  beforeAll(async () => {
    BR = (await prisma.branch.create({ data: { code: `py${sfx}`, name: 'PY' } })).id;
    await makeUser(`owner@py${sfx}.test`, 'owner', null);
    owner = await tokenFor(`owner@py${sfx}.test`);
    await makeUser(`rec@py${sfx}.test`, 'receptionist', `py${sfx}`);
    recep = await tokenFor(`rec@py${sfx}.test`);
    for (const k of ['ptFull', 'ptPart', 'mkt', 'sale']) ids[k] = (await makeUser(`${k}@py${sfx}.test`, k.startsWith('pt') ? 'trainer' : 'sales', `py${sfx}`)).id;

    memberPkg = (await prisma.package.create({ data: { name: `PM ${sfx}`, type: 'month', durationDays: 30, price: 1000, branchId: BR } })).id;
    ptPkg = (await prisma.package.create({ data: { name: `PP ${sfx}`, type: 'session', category: 'pt_1on1', sessions: 10, price: 1000, branchId: BR } })).id;

    // member sales by `sale`: 12M + 8M, a -1M adjustment payment, and a 3M payment confirmed and refunded in the same month
    const m1 = await contract({ pkg: memberPkg, sale: ids.sale, total: 20_000_000 });
    await pay(m1.id, 12_000_000, 5);
    await pay(m1.id, 8_000_000, 6);
    await pay(m1.id, -1_000_000, 7);
    await pay(m1.id, 3_000_000, 8, { status: 'refunded', refundedDay: 9 });
    // member sale by marketing: 10M
    const m2 = await contract({ pkg: memberPkg, sale: ids.mkt, total: 10_000_000 });
    await pay(m2.id, 10_000_000, 11);
    // PT contract of the full-time PT: 35M, 10 sessions, 3 taught
    const a = await contract({ pkg: ptPkg, pt: ids.ptFull, sale: ids.sale, total: 35_000_000, sessions: 10 });
    await pay(a.id, 35_000_000, 12);
    for (const d of [13, 14, 15]) await session(ids.ptFull, a.id, a.memberId, d);
    // PT contract of the part-time PT: 20M, 10 sessions, 2 taught
    const b = await contract({ pkg: ptPkg, pt: ids.ptPart, total: 20_000_000, sessions: 10 });
    await pay(b.id, 20_000_000, 12);
    for (const d of [16, 17]) await session(ids.ptPart, b.id, b.memberId, d);
    // PT package sold by marketing without a PT in charge: 10M
    const c = await contract({ pkg: ptPkg, sale: ids.mkt, total: 10_000_000, sessions: 10 });
    await pay(c.id, 10_000_000, 18);
    // two completed group classes of the full-time PT
    for (const d of [19, 20]) await prisma.groupClass.create({ data: { branchId: BR, trainerId: ids.ptFull, startAt: at(d), endAt: new Date(at(d).getTime() + 3600000), status: 'completed', completedAt: at(d) } });

    expect((await profile(ids.ptFull, { position: 'pt_fulltime', base_salary: 10_000_000, has_insurance: true, tax_mode: 'progressive', dependents: 0, active: true })).status).toBe(200);
    expect((await profile(ids.ptPart, { position: 'pt_parttime', base_salary: 5_000_000, has_insurance: false, tax_mode: 'flat10', dependents: 0, active: true })).status).toBe(200);
    expect((await profile(ids.mkt, { position: 'marketing', base_salary: 8_000_000, has_insurance: true, tax_mode: 'progressive', dependents: 0, active: true })).status).toBe(200);
    expect((await profile(ids.sale, { position: 'sale', base_salary: 0, has_insurance: false, tax_mode: 'none', dependents: 0, active: true })).status).toBe(200);
  });

  it('only the owner can read or change payroll', async () => {
    expect((await request(app).get('/api/payroll/settings').set(auth(recep))).status).toBe(403);
    expect((await request(app).get('/api/payroll/preview').query({ month: MONTH }).set(auth(recep))).status).toBe(403);
    expect((await request(app).put(`/api/payroll/profiles/${ids.sale}`).set(auth(recep)).send({})).status).toBe(403);
  });

  it('settings default to the owner structure, round-trip and validate', async () => {
    const g = await request(app).get('/api/payroll/settings').set(auth(owner));
    expect(g.status).toBe(200);
    expect(g.body.data.classRate).toBe(100000);
    expect(g.body.data.taxBrackets).toEqual([]);
    expect(g.body.data.insuranceBase).toBe(5_500_000);
    expect(g.body.data.fixedTax).toBe(0);
    expect(g.body.data.memberTiers[0]).toEqual({ upTo: 15000000, rate: 1.5 });
    const same = await request(app).put('/api/payroll/settings').set(auth(owner)).send(g.body.data);
    expect(same.status).toBe(200);
    expect((await request(app).put('/api/payroll/settings').set(auth(owner)).send({ ...g.body.data, ptSessionShare: 0.5 })).status).toBe(400);
    expect((await request(app).put('/api/payroll/settings').set(auth(owner)).send({ ...g.body.data, memberTiers: [{ upTo: 100, rate: 1 }] })).status).toBe(400);
  });

  it('lists the staff list only (no owner), with their payroll profile, and edits name and position in sync', async () => {
    await prisma.staffProfile.upsert({ where: { userId: ids.ptFull }, update: { active: true }, create: { userId: ids.ptFull, position: 'pt_fulltime', active: true } });
    const r = await request(app).get('/api/payroll/profiles').set(auth(owner));
    expect(r.status).toBe(200);
    const mine = r.body.data.find((x: { user_id: string }) => x.user_id === ids.ptFull);
    expect(mine.profile.position).toBe('pt_fulltime');
    expect(mine.roles).toContain('trainer');
    expect(mine.branch_codes).toContain(`py${sfx}`);
    expect(r.body.data.every((x: { roles: string[] }) => !x.roles.includes('owner'))).toBe(true);
    const put = await request(app).put(`/api/payroll/profiles/${ids.ptFull}`).set(auth(owner)).send({ ...mine.profile, name: 'PT Full Doi Ten', position: 'pt_parttime' });
    expect(put.status).toBe(200);
    const u = await prisma.user.findUniqueOrThrow({ where: { id: ids.ptFull }, include: { staffProfile: true } });
    expect(u.name).toBe('PT Full Doi Ten');
    expect(u.staffProfile?.position).toBe('pt_parttime');
    await request(app).put(`/api/payroll/profiles/${ids.ptFull}`).set(auth(owner)).send({ ...mine.profile, name: 'PT Full Doi Ten', position: 'pt_fulltime' });
  });

  it('computes the full-time PT: 40% now, 60% per taught session, group classes, insurance on fixed base, fixed tax 0', async () => {
    const r = await row('ptFull');
    expect(r.pt_sales).toBe(35_000_000);
    expect(r.pt_rate).toBe(27);
    expect(r.pt_immediate).toBe(3_780_000);
    expect(r.pt_sessions_taught).toBe(3);
    expect(r.pt_session_pay).toBe(1_701_000);
    expect(r.group_classes).toBe(2);
    expect(r.group_pay).toBe(200_000);
    expect(r.member_commission).toBe(0);
    expect(r.gross).toBe(10_000_000 + 3_780_000 + 1_701_000 + 200_000);
    expect(r.insurance).toBe(577_500);
    expect(r.tax).toBe(0);
    expect(r.tax_pending).toBe(false);
    expect(r.net).toBe(15_681_000 - 577_500);
  });

  it('computes the part-time PT without insurance and with flat 10% tax', async () => {
    const r = await row('ptPart');
    expect(r.pt_sales).toBe(20_000_000);
    expect(r.pt_rate).toBe(25);
    expect(r.pt_immediate).toBe(2_000_000);
    expect(r.pt_session_pay).toBe(600_000);
    expect(r.gross).toBe(7_600_000);
    expect(r.insurance).toBe(0);
    expect(r.tax).toBe(760_000);
    expect(r.net).toBe(6_840_000);
  });

  it('computes marketing: Bang 1, Bang 4 on the whole gym, PT sale without a PT, no sessions or classes', async () => {
    const r = await row('mkt');
    expect(r.member_sales).toBe(10_000_000);
    expect(r.member_commission).toBe(150_000);
    expect(r.marketing_commission).toBe(435_000);
    expect(r.pt_sales).toBe(10_000_000);
    expect(r.pt_immediate).toBe(1_000_000);
    expect(r.pt_session_pay).toBe(0);
    expect(r.group_pay).toBe(0);
    expect(r.gross).toBe(8_000_000 + 150_000 + 435_000 + 1_000_000);
    expect(r.insurance).toBe(577_500);
    expect(r.tax_pending).toBe(false);
  });

  it('unpaid PT contract: unit price follows thuc thu at teaching time, the rest is topped up as Phan bu HH day in the month it is paid', async () => {
    const u = (await makeUser(`ptInst@py${sfx}.test`, 'trainer', `py${sfx}`)).id;
    expect((await profile(u, { position: 'pt_parttime', base_salary: 0, has_insurance: false, tax_mode: 'none', dependents: 0, active: true })).status).toBe(200);
    const c = await contract({ pkg: ptPkg, pt: u, total: 10_000_000, sessions: 20 });
    await pay(c.id, 5_000_000, 12);
    for (let d = 13; d <= 22; d++) await session(u, c.id, c.memberId, d);
    const get = async (month: string) => {
      const r = await request(app).get('/api/payroll/preview').query({ month }).set(auth(owner));
      return (r.body.data.rows as Record<string, number>[]).find((x) => (x.user_id as unknown) === u)!;
    };
    const may = await get('2031-05');
    expect(may.pt_session_pay).toBe(375_000);
    expect(may.pt_session_makeup).toBe(0);
    await prisma.payment.create({ data: { contractId: c.id, branchId: BR, method: 'cash', amount: 5_000_000, status: 'confirmed', ref: `PI${sfx}`, confirmedAt: new Date('2031-06-03T10:00:00+07:00') } });
    for (const d of [5, 6]) await prisma.ptSession.create({ data: { branchId: BR, trainerId: u, memberId: c.memberId, contractId: c.id, startAt: new Date(`2031-06-0${d}T10:00:00+07:00`), endAt: new Date(`2031-06-0${d}T11:00:00+07:00`), status: 'completed', completedAt: new Date(`2031-06-0${d}T10:00:00+07:00`) } });
    const jun = await get('2031-06');
    expect(jun.pt_session_pay).toBe(150_000);
    expect(jun.pt_session_makeup).toBe(375_000);
    expect(jun.gross).toBe(525_000 + 500_000);
    expect((await get('2031-05')).pt_session_pay).toBe(375_000);
  });

  it('member commission uses thuc thu: payments minus refunds and negative payments', async () => {
    const r = await row('sale');
    expect(r.member_sales).toBe(19_000_000);
    expect(r.member_commission).toBe(325_000);
    expect(r.pt_sales).toBe(0);
    expect(r.gross).toBe(325_000);
  });

  it('applies penalties and adjustments, then closing freezes the month', async () => {
    const adj = await request(app).put('/api/payroll/adjustments').set(auth(owner)).send({ user_id: ids.ptFull, month: MONTH, penalty: 100_000, adjustment: 50_000, note: 'tre 2 buoi' });
    expect(adj.status).toBe(200);
    const r = await row('ptFull');
    expect(r.net).toBe(15_681_000 - 577_500 - 100_000 + 50_000);
    expect(r.note).toBe('tre 2 buoi');

    const close = await request(app).post('/api/payroll/close').set(auth(owner)).send({ month: MONTH });
    expect(close.status).toBe(200);
    expect(close.body.data.status).toBe('closed');
    expect((await request(app).post('/api/payroll/close').set(auth(owner)).send({ month: MONTH })).status).toBe(409);
    expect((await request(app).put('/api/payroll/adjustments').set(auth(owner)).send({ user_id: ids.ptFull, month: MONTH, penalty: 0, adjustment: 0 })).status).toBe(409);

    const before = await row('sale');
    const extra = await contract({ pkg: memberPkg, sale: ids.sale, total: 5_000_000 });
    await pay(extra.id, 5_000_000, 21);
    const after = await row('sale');
    expect(after.member_sales).toBe(before.member_sales);
    const list = await request(app).get('/api/payroll/periods').set(auth(owner));
    expect(list.body.data.find((p: { month: string }) => p.month === MONTH).status).toBe('closed');

    expect((await request(app).post('/api/payroll/reopen').set(auth(owner)).send({ month: MONTH })).status).toBe(200);
    const reopened = await row('sale');
    expect(reopened.member_sales).toBe(24_000_000);
    expect((await request(app).post('/api/payroll/reopen').set(auth(owner)).send({ month: MONTH })).status).toBe(409);
  });

  it('closing builds one Google Sheet for the month, a tab per staff member, with sales and PT session lines', async () => {
    const url = 'https://script.google.com/macros/s/AKfycbTESTpayroll/exec';
    const bad = await request(app).put('/api/payroll/sheet-config').set(auth(owner)).send({ url: 'https://example.com/x', folder: '' });
    expect(bad.status).toBe(400);
    expect((await request(app).put('/api/payroll/sheet-config').set(auth(recep)).send({ url, folder: '' })).status).toBe(403);
    const cfg = await request(app).put('/api/payroll/sheet-config').set(auth(owner)).send({ url, folder: 'https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp' });
    expect(cfg.status).toBe(200);
    expect(cfg.body.data.folder_id).toBe('1AbCdEfGhIjKlMnOp');
    const code = await request(app).get('/api/payroll/sheet-script').set(auth(owner));
    expect(code.body.data.code).toContain('create_payroll_sheets');

    let posted: { key: string; action: string; folder_id: string; staff: { user_id: string; name: string; sales: { kind: string; amount: number }[]; sessions: { member_name: string; package_name: string; sessions: number; unit_price: number; amount: number }[] }[] } | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_u: string, init: { body: string }) => {
        posted = JSON.parse(init.body);
        const tabs = posted!.staff.map((x, i) => ({ user_id: x.user_id, gid: 100 + i }));
        return new Response(JSON.stringify({ ok: true, url: 'https://docs.google.com/spreadsheets/d/MONTHSHEET/edit', tabs }), { status: 200 });
      }),
    );

    const close = await request(app).post('/api/payroll/close').set(auth(owner)).send({ month: MONTH });
    expect(close.status).toBe(200);
    expect(close.body.data.sheets).toBe('running');
    let view = await request(app).get('/api/payroll/sheets').query({ month: MONTH }).set(auth(owner));
    for (let i = 0; i < 50 && view.body.data.status !== 'done'; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      view = await request(app).get('/api/payroll/sheets').query({ month: MONTH }).set(auth(owner));
    }
    expect(view.body.data.status).toBe('done');
    expect(view.body.data.url).toBe('https://docs.google.com/spreadsheets/d/MONTHSHEET/edit');
    expect(view.body.data.staff.find((x: { user_id: string }) => x.user_id === ids.ptFull).url).toMatch(/MONTHSHEET\/edit#gid=\d+$/);
    expect((await request(app).get('/api/payroll/sheets').query({ month: MONTH }).set(auth(recep))).status).toBe(403);

    expect(posted!.key).toBeTruthy();
    expect(posted!.folder_id).toBe('1AbCdEfGhIjKlMnOp');
    const pt = posted!.staff.find((x) => x.user_id === ids.ptFull)!;
    expect(pt.sessions).toHaveLength(1);
    expect(pt.sessions[0]).toMatchObject({ sessions: 3, unit_price: 567_000, amount: 1_701_000 });
    expect(pt.sessions[0].package_name).toBe(`PP ${sfx}`);
    expect(pt.sales.filter((l) => l.kind === 'pt').reduce((a, l) => a + l.amount, 0)).toBe(35_000_000);
    const sale = posted!.staff.find((x) => x.user_id === ids.sale)!;
    expect(sale.sessions).toHaveLength(0);
    expect(sale.sales.filter((l) => l.kind === 'member').reduce((a, l) => a + l.amount, 0)).toBe(24_000_000);

    const again = await request(app).post('/api/payroll/sheets/retry').set(auth(owner)).send({ month: MONTH });
    expect(again.status).toBe(200);
    expect((await request(app).post('/api/payroll/reopen').set(auth(owner)).send({ month: MONTH })).status).toBe(200);
    await request(app).put('/api/payroll/sheet-config').set(auth(owner)).send({ url: '', folder: '' });
  });

  it('rejects an invalid month', async () => {
    expect((await request(app).get('/api/payroll/preview').query({ month: '2031-13' }).set(auth(owner))).status).toBe(400);
  });
});

import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../src/lib/prisma';
import { app, branchId, makeUser, tokenFor } from './helpers';

let nb: string;
let t1: string;
let t1Id: string;
let t2: string;
let rec: string;
let memberId: string;
let inbodyId: string;
const u = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
const h = (t: string) => ({ Authorization: `Bearer ${t}`, 'X-Branch-Id': nb });
const DOB = new Date('1992-01-01');
const AGE = Math.floor((Date.now() - DOB.getTime()) / 31557600000);
const inputs = { gender: 'female', age: AGE, height: 155, weight: 74, habit: 'eat_out', allergies: 'tôm', body_type: 'I', goal: 'lose', activity: 'light' };
const body = () => ({ inbody_id: inbodyId, inputs, result: { tdee: 2203 } });

const ptClient = async (id: string, trainerId: string, phoneFill: string, withDob: boolean) => {
  const m = await prisma.member.create({ data: { code: `MP${id}`, name: 'MP Member', phone: `07${id.replace(/\D/g, '').padEnd(8, phoneFill).slice(0, 8)}`, gender: 'female', ...(withDob ? { dob: DOB } : {}), branchId: nb } });
  const pkg = await prisma.package.create({ data: { name: `MPPT ${id}`, type: 'session', category: 'pt_1on1', sessions: 10, price: 1000, branchId: nb } });
  await prisma.contract.create({ data: { memberId: m.id, branchId: nb, status: 'active', totalAmount: 1000, sessionsTotal: 10, sessionsLeft: 10, code: `MPC${id}`, packageId: pkg.id, ptUserId: trainerId } });
  return m.id;
};

beforeAll(async () => {
  nb = await branchId('nb');
  const id = u();
  const t1u = await makeUser(`mp1${id}@t.local`, 'trainer', 'nb');
  t1Id = t1u.id;
  await makeUser(`mp2${id}@t.local`, 'trainer', 'nb');
  await makeUser(`mpr${id}@t.local`, 'receptionist', 'nb');
  t1 = await tokenFor(`mp1${id}@t.local`);
  t2 = await tokenFor(`mp2${id}@t.local`);
  rec = await tokenFor(`mpr${id}@t.local`);
  memberId = await ptClient(id, t1Id, '5', true);
  inbodyId = (await prisma.inbodyRecord.create({ data: { memberId, measuredOn: new Date('2026-12-01'), weight: 74, height: 155, bodyFat: 35, muscle: 22 } })).id;
});

describe('meal plans', () => {
  it('PT lists inbody records and saves one plan per record', async () => {
    const ib = await request(app).get(`/api/pt-app/clients/${memberId}/inbody`).set(h(t1));
    expect(ib.status).toBe(200);
    expect(ib.body.data).toHaveLength(1);
    const c = await request(app).post(`/api/pt-app/clients/${memberId}/meal-plans`).set(h(t1)).send(body());
    expect(c.status).toBe(201);
    const l = await request(app).get(`/api/pt-app/clients/${memberId}/meal-plans`).set(h(t1));
    expect(l.body.data).toHaveLength(1);
    expect(l.body.data[0].inbody_id).toBe(inbodyId);
    expect(l.body.meta.prefill).toMatchObject({ gender: 'female', age: AGE });
    const dup = await request(app).post(`/api/pt-app/clients/${memberId}/meal-plans`).set(h(t1)).send(body());
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('PLAN_EXISTS');
  });

  it('other trainer cannot access the client', async () => {
    expect((await request(app).get(`/api/pt-app/clients/${memberId}/inbody`).set(h(t2))).status).toBe(404);
    expect((await request(app).get(`/api/pt-app/clients/${memberId}/meal-plans`).set(h(t2))).status).toBe(404);
    expect((await request(app).post(`/api/pt-app/clients/${memberId}/meal-plans`).set(h(t2)).send(body())).status).toBe(404);
  });

  it('rejects inputs that differ from the chosen inbody record', async () => {
    const second = (await prisma.inbodyRecord.create({ data: { memberId, measuredOn: new Date('2026-12-02'), weight: 73, height: 155, bodyFat: 34, muscle: 22 } })).id;
    const r = await request(app).post(`/api/pt-app/clients/${memberId}/meal-plans`).set(h(t1)).send({ inbody_id: second, inputs, result: {} });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('INPUT_MISMATCH');
  });

  it('rejects an inbody record of another member and a profile without birth date', async () => {
    const id = u();
    const other = await ptClient(id, t1Id, '6', false);
    const r1 = await request(app).post(`/api/pt-app/clients/${other}/meal-plans`).set(h(t1)).send(body());
    expect(r1.status).toBe(400);
    expect(r1.body.error.code).toBe('PROFILE_INCOMPLETE');
    await prisma.member.update({ where: { id: other }, data: { dob: DOB } });
    const r2 = await request(app).post(`/api/pt-app/clients/${other}/meal-plans`).set(h(t1)).send(body());
    expect(r2.status).toBe(404);
  });

  it('rejects invalid inputs', async () => {
    const r = await request(app).post(`/api/pt-app/clients/${memberId}/meal-plans`).set(h(t1)).send({ ...body(), inputs: { ...inputs, weight: 5 } });
    expect(r.status).toBe(400);
  });

  it('receptionist can read and is allowed to create', async () => {
    expect((await request(app).get(`/api/members/${memberId}/meal-plans`).set(h(rec))).status).toBe(200);
    expect((await request(app).post(`/api/members/${memberId}/meal-plans`).set(h(rec)).send(body())).status).not.toBe(403);
  });
});

describe('meal plan edit', () => {
  it('PT edits own plan, other PTs cannot', async () => {
    const l = await request(app).get(`/api/pt-app/clients/${memberId}/meal-plans`).set(h(t1));
    const planId = l.body.data.find((p: { inbody_id: string }) => p.inbody_id === inbodyId).id;
    const up = await request(app).put(`/api/pt-app/clients/${memberId}/meal-plans/${planId}`).set(h(t1)).send({ inputs: { ...inputs, body_type: 'V' }, result: { tdee: 1 } });
    expect(up.status).toBe(200);
    const l2 = await request(app).get(`/api/pt-app/clients/${memberId}/meal-plans`).set(h(t1));
    expect(l2.body.data.find((p: { id: string }) => p.id === planId).inputs.body_type).toBe('V');
    expect((await request(app).put(`/api/pt-app/clients/${memberId}/meal-plans/${planId}`).set(h(t2)).send({ inputs, result: {} })).status).toBe(404);
    expect((await request(app).put(`/api/members/${memberId}/meal-plans/${planId}`).set(h(rec)).send({ inputs, result: {} })).status).not.toBe(403);
  });
});

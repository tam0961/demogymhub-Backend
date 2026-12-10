import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/lib/prisma';
import { notifyLead, transport } from '../src/lib/push';
import { remindGroupSignup, remindUpcoming } from '../src/modules/push/reminders';
import { app, branchId, makeUser, tokenFor } from './helpers';

let t1: string;
let t1Id: string;
let nb: string;
const ep = `https://push.example.test/${Date.now()}`;
const sub = { endpoint: ep, keys: { p256dh: 'BPk', auth: 'au' } };

beforeAll(async () => {
  nb = await branchId('nb');
  const id = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
  t1Id = (await makeUser(`push${id}@t.local`, 'trainer', 'nb')).id;
  t1 = await tokenFor(`push${id}@t.local`);
});

describe('push', () => {
  const h = () => ({ Authorization: `Bearer ${t1}`, 'X-Branch-Id': nb });

  it('requires auth', async () => {
    expect((await request(app).get('/api/push/key')).status).toBe(401);
  });

  it('reports the public key when VAPID is set', async () => {
    const r = await request(app).get('/api/push/key').set(h());
    expect(r.status).toBe(200);
    expect(r.body.data.enabled).toBe(true);
    expect(r.body.data.public_key).toBeTruthy();
  });

  it('subscribes idempotently and unsubscribes', async () => {
    expect((await request(app).post('/api/push/subscribe').set(h()).send(sub)).status).toBe(201);
    expect((await request(app).post('/api/push/subscribe').set(h()).send(sub)).status).toBe(201);
    expect(await prisma.pushSubscription.count({ where: { userId: t1Id } })).toBe(1);
    expect((await request(app).post('/api/push/unsubscribe').set(h()).send({ endpoint: ep })).status).toBe(200);
    expect(await prisma.pushSubscription.count({ where: { userId: t1Id } })).toBe(0);
  });

  it('rejects a bad subscription', async () => {
    expect((await request(app).post('/api/push/subscribe').set(h()).send({ endpoint: 'x' })).status).toBe(400);
  });
});

describe('push triggers', () => {
  it('reminds once per slot 30 min ahead, skips far sessions, and notifies a new lead', async () => {
    await prisma.pushSubscription.create({ data: { userId: t1Id, endpoint: `https://push.example.test/r${Date.now()}`, p256dh: 'k', auth: 'a' } });
    const spy = vi.spyOn(transport, 'send').mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    const startAt = new Date(Date.now() + 25 * 60000);
    await prisma.ptSession.create({ data: { branchId: nb, trainerId: t1Id, startAt, endAt: new Date(startAt.getTime() + 3600000) } });
    const far = new Date(Date.now() + 3 * 3600000);
    await prisma.ptSession.create({ data: { branchId: nb, trainerId: t1Id, startAt: far, endAt: new Date(far.getTime() + 3600000) } });
    expect(await remindUpcoming()).toBe(1);
    expect(await remindUpcoming()).toBe(0);
    expect(spy).toHaveBeenCalledTimes(1);
    notifyLead(t1Id, { name: 'Lead X', phone: '0900000009' });
    await new Promise((r) => setTimeout(r, 200));
    expect(spy).toHaveBeenCalledTimes(2);
    expect(String(spy.mock.calls[1][1])).toContain('Lead X');
    spy.mockRestore();
  });
});

describe('group signup reminder', () => {
  it('fires once on Saturday 20:00 VN and not at other times', async () => {
    await prisma.pushSubscription.create({ data: { userId: t1Id, endpoint: `https://push.example.test/s${Date.now()}`, p256dh: 'k', auth: 'a' } });
    const spy = vi.spyOn(transport, 'send').mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    const sat = new Date(Date.UTC(2031, 0, 4, 13, 5));
    expect(await remindGroupSignup(new Date(Date.UTC(2031, 0, 4, 12, 5)))).toBe(0);
    expect(await remindGroupSignup(sat)).toBeGreaterThanOrEqual(1);
    expect(await remindGroupSignup(sat)).toBe(0);
    spy.mockRestore();
  });
});

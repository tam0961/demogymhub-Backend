import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../src/lib/prisma';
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

  it('reports disabled without VAPID keys', async () => {
    const r = await request(app).get('/api/push/key').set(h());
    expect(r.status).toBe(200);
    expect(r.body.data.enabled).toBe(false);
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

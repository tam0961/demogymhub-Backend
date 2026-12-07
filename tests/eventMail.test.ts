import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../src/lib/prisma';
import { addDays, dateOnly, todayVN } from '../src/lib/dates';
import { bookingOutbox } from '../src/modules/pt/booking-mail';
import { mailContractActivated, mailSignedContract } from '../src/modules/events/mail';
import { app, makeUser, tokenFor } from './helpers';

const sfx = Date.now().toString(36);
let own = '';
let rec = '';
let branch = '';
const today = dateOnly(todayVN());

const hOwn = () => ({ Authorization: `Bearer ${own}` });
const cfg = (over: object = {}) => ({ enabled: true, subject: 'HD {{ma_hop_dong}}', intro: 'Chao {{ten_hoi_vien}}', footer: 'Cam on', attach: false, ...over });

async function mkContract(email: string | null, endDays: number) {
  const m = await prisma.member.create({ data: { code: `EM${sfx}${Math.random().toString(36).slice(2, 6)}`, name: 'Khach Mail', phone: `09${Math.floor(Math.random() * 1e8)}`.slice(0, 10), email, branchId: branch } });
  const pkg = await prisma.package.findFirstOrThrow({ where: { category: 'member' } });
  return prisma.contract.create({
    data: { code: `EMC${sfx}${Math.random().toString(36).slice(2, 6)}`, memberId: m.id, packageId: pkg.id, branchId: branch, status: 'active', totalAmount: 1000000, paidAmount: 1000000, startDate: addDays(today, -10), endDate: addDays(today, endDays) },
  });
}

beforeAll(async () => {
  const code = `em${sfx}`;
  branch = (await prisma.branch.create({ data: { code, name: 'EM' } })).id;
  await makeUser(`rec@${code}.test`, 'receptionist', code);
  await makeUser(`own@${code}.test`, 'owner', null);
  rec = await tokenFor(`rec@${code}.test`);
  own = await tokenFor(`own@${code}.test`);
});

afterAll(async () => {
  await prisma.setting.deleteMany({ where: { key: 'event_mail' } });
});

describe('event mail settings', () => {
  it('returns defaults for all four events, receptionist can read, only owner can save', async () => {
    const r = await request(app).get('/api/settings/event-mail').set({ Authorization: `Bearer ${rec}` });
    expect(r.status).toBe(200);
    expect(Object.keys(r.body.data).sort()).toEqual(['new_contract', 'ticket_freeze', 'ticket_transfer', 'ticket_upgrade']);
    expect(r.body.data.ticket_freeze.enabled).toBe(true);
    expect(r.body.data.new_contract.enabled).toBe(true);
    const deny = await request(app).put('/api/settings/event-mail/new_contract').set({ Authorization: `Bearer ${rec}` }).send(cfg());
    expect(deny.status).toBe(403);
    const ok = await request(app).put('/api/settings/event-mail/new_contract').set(hOwn()).send(cfg({ subject: 'Moi {{ma_hop_dong}}' }));
    expect(ok.status).toBe(200);
    const back = await request(app).get('/api/settings/event-mail').set(hOwn());
    expect(back.body.data.new_contract.subject).toBe('Moi {{ma_hop_dong}}');
  });

  it('rejects an unknown event and an empty subject', async () => {
    expect((await request(app).put('/api/settings/event-mail/nope').set(hOwn()).send(cfg())).status).toBe(400);
    expect((await request(app).put('/api/settings/event-mail/ticket_upgrade').set(hOwn()).send(cfg({ subject: '' }))).status).toBe(400);
  });
});

describe('event mail sending', () => {
  it('mails the member once when a contract is activated and the event is on', async () => {
    await request(app).put('/api/settings/event-mail/new_contract').set(hOwn()).send(cfg({ subject: 'HD {{ma_hop_dong}}' }));
    const c = await mkContract('khach@example.test', 30);
    bookingOutbox.length = 0;
    await mailContractActivated(c.id);
    await mailContractActivated(c.id);
    const sent = bookingOutbox.filter((m) => m.to === 'khach@example.test');
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toBe(`HD ${c.code}`);
    expect(sent[0].html).toContain('Chao Khach Mail');
  });

  it('mails the signed contract with the configured template, once, and activation does not repeat it', async () => {
    await request(app).put('/api/settings/event-mail/new_contract').set(hOwn()).send(cfg({ subject: 'Da ky {{ma_hop_dong}}', attach: true }));
    const c = await mkContract('ky@example.test', 30);
    bookingOutbox.length = 0;
    const files = [{ filename: `${c.code}.pdf`, content: 'JVBERg==' }];
    await mailSignedContract(c.id, files);
    await mailSignedContract(c.id, files);
    await mailContractActivated(c.id);
    const sent = bookingOutbox.filter((m) => m.to === 'ky@example.test');
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toBe(`Da ky ${c.code}`);
    expect(sent[0].html).toContain('Chao Khach Mail');
  });

  it('sends nothing when the event is off or the member has no email', async () => {
    await request(app).put('/api/settings/event-mail/new_contract').set(hOwn()).send(cfg({ enabled: false }));
    const c1 = await mkContract('off@example.test', 30);
    bookingOutbox.length = 0;
    await mailContractActivated(c1.id);
    expect(bookingOutbox).toHaveLength(0);
    await request(app).put('/api/settings/event-mail/new_contract').set(hOwn()).send(cfg());
    const c2 = await mkContract(null, 30);
    await mailContractActivated(c2.id);
    expect(bookingOutbox).toHaveLength(0);
  });
});

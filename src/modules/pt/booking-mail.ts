import { config } from '../../config';
import { fmtDate } from '../../lib/dates';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';

export const bookingOutbox: { to: string; cc?: string; subject: string; html: string }[] = [];

interface Line { date: string; start: string; end: string; muscle_group: string | null }

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const dmy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

async function callWebhook(payload: Record<string, unknown>) {
  try {
    const w = await fetch(config.MAIL_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ secret: config.MAIL_WEBHOOK_SECRET, ...payload }),
    });
    const j = (await w.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
    if (!w.ok || !j?.ok) logger.warn({ action: payload.action, status: w.status, error: j?.error }, 'apps script webhook failed');
  } catch (e) {
    logger.warn({ action: payload.action, err: (e as Error).message }, 'apps script webhook error');
  }
}

export async function syncCalendar(action: 'calendar_create' | 'calendar_delete', memberName: string, lines: Line[]) {
  if (!config.MAIL_WEBHOOK_URL || !config.MAIL_WEBHOOK_SECRET) return;
  await Promise.all(lines.map((l) => callWebhook({ action, title: `Lớp ${l.muscle_group ?? 'PT nhóm'} - ${memberName}`, date: l.date, start: l.start, end: l.end })));
}

export interface MailFile { filename: string; content: string }

export async function deliver(to: string, subject: string, html: string, cc?: string, files?: MailFile[]) {
  if (config.APP_ENV === 'test') bookingOutbox.push({ to, cc, subject, html });
  if (config.MAIL_WEBHOOK_URL && config.MAIL_WEBHOOK_SECRET) {
    await callWebhook({ action: 'mail', to, cc, subject, html, ...(files?.length ? { attachments: files.map((f) => ({ name: f.filename, base64: f.content })) } : {}) });
    return;
  }
  if (!config.MAIL_API_KEY || !config.MAIL_FROM) {
    logger.info({ to, subject }, 'booking mail skipped: MAIL_API_KEY or MAIL_FROM not set');
    return;
  }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.MAIL_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: config.MAIL_FROM, to: [to], ...(cc ? { cc: [cc] } : {}), subject, html, ...(files?.length ? { attachments: files } : {}) }),
  });
  if (!r.ok) logger.warn({ to, status: r.status }, 'booking mail failed');
}

export async function sendBookingMails(member: { id: string; name: string; phone: string; email: string | null }, lines: Line[]) {
  try {
    const contracts = await prisma.contract.findMany({
      where: { memberId: member.id, status: 'active', package: { category: 'pt_group' } },
      select: { sessionsLeft: true, endDate: true },
    });
    const remain = contracts.reduce((t, c) => t + (c.sessionsLeft ?? 0), 0);
    const end = contracts.map((c) => c.endDate).filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0];
    const list = lines.map((l) => `<li>${dmy(l.date)} ${l.start}${l.muscle_group ? ` (${esc(l.muscle_group)})` : ''}</li>`).join('');
    if (member.email) {
      const endText = end ? `<p><b>Ngày kết thúc gói tập:</b> ${dmy(fmtDate(end)!)}</p>` : '';
      await deliver(member.email, 'Xác nhận đăng ký lớp - TH Gym', `<p>Chào ${esc(member.name)},</p><p>Bạn đã đăng ký thành công:</p><ul>${list}</ul><p><b>Số buổi còn lại:</b> ${remain}</p>${endText}<p>Hẹn gặp bạn tại TH Gym</p>`, config.BOOKING_ADMIN_EMAIL || undefined);
    }
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'booking mail error');
  }
}

export async function sendCancelMail(who: { name: string; email: string | null; memberId: string }, lines: Line[]) {
  if (!who.email) return;
  try {
    const contracts = await prisma.contract.findMany({
      where: { memberId: who.memberId, status: 'active', package: { category: 'pt_group' } },
      select: { sessionsLeft: true },
    });
    const remain = contracts.reduce((t, c) => t + (c.sessionsLeft ?? 0), 0);
    const list = lines.map((l) => `<li>${dmy(l.date)} ${l.start}${l.muscle_group ? ` (${esc(l.muscle_group)})` : ''}</li>`).join('');
    await deliver(who.email, 'Hủy đăng ký lớp thành công - TH Gym', `<p>Chào ${esc(who.name)},</p><p>Bạn đã hủy thành công lớp:</p><ul>${list}</ul><p><b>Tổng số buổi còn lại:</b> ${remain}</p>`);
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'cancel mail error');
  }
}

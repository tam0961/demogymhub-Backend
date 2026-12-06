import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { config } from '../../config';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { deliver, type MailFile } from '../pt/booking-mail';
import { contractPdf } from './pdf';

const KEY = 'contract_drive';
const SCRIPT_RE = /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/;
const FOLDER_RE = /^[\w-]{10,100}$/;

export interface DriveCfg {
  url: string;
  folderId: string;
  secret: string;
}

export async function getDriveCfg(): Promise<DriveCfg> {
  const row = await prisma.setting.findUnique({ where: { key: KEY } });
  return { url: '', folderId: '', secret: '', ...((row?.value ?? {}) as Partial<DriveCfg>) };
}

export async function saveDriveCfg(cfg: DriveCfg) {
  const value = cfg as unknown as Prisma.InputJsonValue;
  await prisma.setting.upsert({ where: { key: KEY }, create: { key: KEY, value }, update: { value } });
  return cfg;
}

export async function ensureDriveSecret(): Promise<DriveCfg> {
  const c = await getDriveCfg();
  if (c.secret) return c;
  return saveDriveCfg({ ...c, secret: crypto.randomBytes(18).toString('base64url') });
}

export const validScriptUrl = (s: string) => s === '' || SCRIPT_RE.test(s);
export const validFolderId = (s: string) => s === '' || FOLDER_RE.test(s);
export const folderIdOf = (input: string) => input.match(/\/folders\/([\w-]+)/)?.[1] ?? input.trim();

const TYPE_LABEL: Record<string, string> = { pt_1on1: 'PT', pt_1on2: 'PT', pt_group: 'PT nhóm' };
const safeName = (s: string) => s.replace(/[\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim();
export const contractFileName = (category: string, memberName: string, code: string) => `Hợp đồng ${TYPE_LABEL[category] ?? 'member'} ${safeName(memberName)} ${safeName(code)}.pdf`;
export const monthFolder = (now = new Date()) => {
  const v = new Date(now.getTime() + 7 * 3600_000);
  return `${String(v.getUTCMonth() + 1).padStart(2, '0')}/${v.getUTCFullYear()}`;
};

async function mirror(contractId: string, category: string, code: string, memberName: string, pdf: Buffer) {
  const cfg = await getDriveCfg();
  if (!cfg.url || !cfg.secret) return;
  let url: string | null = null;
  let error: string | null = null;
  try {
    const res = await fetch(cfg.url, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ key: cfg.secret, action: 'save_contract', folder_id: cfg.folderId, name: contractFileName(category, memberName, code), subfolder: monthFolder(), pdf: pdf.toString('base64') }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`Apps Script trả mã ${res.status}`);
    const j = (await res.json().catch(() => null)) as { ok?: boolean; url?: string; error?: string } | null;
    if (!j) throw new Error('Apps Script trả kết quả không hợp lệ');
    if (!j.ok || !j.url) throw new Error(j.error === 'key' ? 'Apps Script từ chối mã bí mật, dán lại script mới' : `Apps Script lỗi: ${j.error ?? 'không rõ'}`);
    url = j.url;
  } catch (e) {
    error = e instanceof Error ? e.message : 'Không lưu được lên Drive';
    logger.error({ err: e, contractId }, 'contract drive mirror failed');
  }
  await prisma.contractFile.update({ where: { contractId }, data: { driveUrl: url, driveError: error } });
}

/** Renders the contract PDF, keeps it in our own database and mirrors it to the owner's Drive when configured. */
export async function storeContractFile(contractId: string, withMirror = true) {
  const c = await prisma.contract.findUnique({ where: { id: contractId }, include: { member: true, package: true, branch: true } });
  if (!c) return null;
  const pdf = await contractPdf(c);
  const data = new Uint8Array(pdf);
  await prisma.contractFile.upsert({
    where: { contractId },
    create: { contractId, data, driveUrl: null, driveError: null },
    update: { data, driveUrl: null, driveError: null },
  });
  if (withMirror) await mirror(contractId, c.package.category, c.code, c.member.name, pdf);
  return pdf;
}

export const storeInBackground = (ids: string[]) => {
  for (const id of ids) void storeContractFile(id).catch((e) => logger.error({ err: e, contractId: id }, 'contract pdf store failed'));
};

const escHtml = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Stores the signed contracts, then emails the PDF(s) to the member when an address is on file. */
export async function storeAndMailSigned(ids: string[]) {
  const files: MailFile[] = [];
  for (const id of ids) {
    try {
      const pdf = await storeContractFile(id);
      const c = await prisma.contract.findUnique({ where: { id }, select: { code: true } });
      if (pdf && c) files.push({ filename: `${c.code}.pdf`, content: pdf.toString('base64') });
    } catch (e) {
      logger.error({ err: e, contractId: id }, 'contract pdf store failed');
    }
  }
  try {
    const head = await prisma.contract.findUnique({ where: { id: ids[0] }, select: { code: true, packageName: true, member: { select: { name: true, email: true } } } });
    if (!head?.member.email || !files.length) return;
    await deliver(
      head.member.email,
      `Hợp đồng ${head.code} - TH Gym`,
      `<p>Chào ${escHtml(head.member.name)},</p><p>Cảm ơn bạn đã đăng ký${head.packageName ? ` gói <b>${escHtml(head.packageName)}</b>` : ''} tại TH Gym. Hợp đồng đã ký được đính kèm trong email này.</p><p>Hẹn gặp bạn tại TH Gym</p>`,
      config.BOOKING_ADMIN_EMAIL || undefined,
      files,
    );
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'signed contract mail error');
  }
}

export async function retryMirror(contractId: string) {
  const f = await prisma.contractFile.findUnique({ where: { contractId }, select: { data: true, contract: { select: { code: true, member: { select: { name: true } }, package: { select: { category: true } } } } } });
  if (!f) return storeContractFile(contractId);
  await mirror(contractId, f.contract.package.category, f.contract.code, f.contract.member.name, Buffer.from(f.data));
  return Buffer.from(f.data);
}

export function driveScriptCode(secret: string): string {
  return `const SECRET = '${secret}';
const FOLDER_NAME = 'Hợp đồng TH Gym';

function doPost(e) {
  try {
    const b = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (b.key !== SECRET) return out({ ok: false, error: 'key' });
    if (b.action !== 'save_contract') return out({ ok: false, error: 'action' });
    let folder;
    if (b.folder_id) {
      folder = DriveApp.getFolderById(b.folder_id);
    } else {
      const it = DriveApp.getFoldersByName(FOLDER_NAME);
      folder = it.hasNext() ? it.next() : DriveApp.createFolder(FOLDER_NAME);
    }
    if (b.subfolder) {
      const sub = folder.getFoldersByName(b.subfolder);
      folder = sub.hasNext() ? sub.next() : folder.createFolder(b.subfolder);
    }
    const old = folder.getFilesByName(b.name);
    while (old.hasNext()) old.next().setTrashed(true);
    const file = folder.createFile(Utilities.newBlob(Utilities.base64Decode(b.pdf), b.mime || 'application/pdf', b.name));
    return out({ ok: true, url: file.getUrl() });
  } catch (err) {
    return out({ ok: false, error: String(err) });
  }
}

function out(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
`;
}

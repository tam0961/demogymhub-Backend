import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { computeStaffSheets, type StaffSheet } from './detail';
import { computePreview } from './service';

const KEY = 'payroll_sheet';
export const SCRIPT_URL_RE = /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/;
const FOLDER_RE = /^[\w-]{10,100}$/;

export interface PayrollSheetCfg {
  url: string;
  folderId: string;
  secret: string;
}

export interface SheetExport {
  status: 'running' | 'done' | 'error';
  at: string;
  url: string | null;
  links: Record<string, string>;
  error: string | null;
  failed: Record<string, string>;
}

export async function getSheetCfg(): Promise<PayrollSheetCfg> {
  const row = await prisma.setting.findUnique({ where: { key: KEY } });
  return { url: '', folderId: '', secret: '', ...((row?.value ?? {}) as Partial<PayrollSheetCfg>) };
}

export async function saveSheetCfg(cfg: PayrollSheetCfg) {
  const value = cfg as unknown as Prisma.InputJsonValue;
  await prisma.setting.upsert({ where: { key: KEY }, create: { key: KEY, value }, update: { value } });
  return cfg;
}

export async function ensureSheetSecret(): Promise<PayrollSheetCfg> {
  const c = await getSheetCfg();
  if (c.secret) return c;
  return saveSheetCfg({ ...c, secret: crypto.randomBytes(18).toString('base64url') });
}

export const validFolderId = (s: string) => s === '' || FOLDER_RE.test(s);

/** Accepts a Drive folder link or a bare id and returns the id. */
export function folderIdOf(input: string): string {
  const m = input.match(/\/folders\/([\w-]+)/);
  return m ? m[1] : input.trim();
}

async function patchSnapshot(month: string, patch: Record<string, unknown>) {
  const period = await prisma.payrollPeriod.findUnique({ where: { month } });
  if (!period || period.status !== 'closed') return;
  const snap = { ...((period.snapshot ?? {}) as Record<string, unknown>), ...patch };
  await prisma.payrollPeriod.update({ where: { month }, data: { snapshot: snap as unknown as Prisma.InputJsonValue } });
}

export async function readExport(month: string): Promise<SheetExport | null> {
  const period = await prisma.payrollPeriod.findUnique({ where: { month } });
  const e = (period?.snapshot as { sheet_export?: SheetExport } | null)?.sheet_export;
  return e ?? null;
}

interface ScriptReply {
  ok: boolean;
  error?: string;
  url?: string;
  tabs?: { user_id: string; gid?: number; error?: string }[];
}

async function callScript(cfg: PayrollSheetCfg, month: string, staff: unknown[]): Promise<ScriptReply> {
  const res = await fetch(cfg.url, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ key: cfg.secret, action: 'create_payroll_sheets', month, folder_id: cfg.folderId, staff }),
    signal: AbortSignal.timeout(280_000),
  });
  if (!res.ok) throw new Error(`Apps Script trả mã ${res.status}`);
  const text = await res.text();
  try {
    return JSON.parse(text) as ScriptReply;
  } catch {
    throw new Error('Apps Script trả kết quả không hợp lệ (kiểm tra đã deploy dạng Web app, quyền Anyone)');
  }
}

/** Builds one Google Sheet for the closed month (a summary tab plus one tab per staff member) through the owner's Apps Script and stores the links on the period. */
export async function exportPayrollSheets(month: string): Promise<SheetExport | null> {
  const cfg = await getSheetCfg();
  if (!cfg.url || !cfg.secret) return null;
  await patchSnapshot(month, { sheet_export: { status: 'running', at: new Date().toISOString(), url: null, links: {}, error: null, failed: {} } satisfies SheetExport });
  let result: SheetExport;
  try {
    const period = await prisma.payrollPeriod.findUnique({ where: { month } });
    let staff = (period?.snapshot as { details?: StaffSheet[] } | null)?.details;
    if (!staff) {
      const pay = new Map<string, number>();
      const rows = (await computePreview(month, undefined, { sessionPayByKey: pay })).rows;
      staff = await computeStaffSheets(month, rows, pay);
    }
    const reply = await callScript(cfg, month, staff);
    if (!reply.ok) throw new Error(reply.error === 'key' ? 'Apps Script từ chối mã bí mật, dán lại script mới' : `Apps Script lỗi: ${reply.error ?? 'không rõ'}`);
    const links: Record<string, string> = {};
    const failed: Record<string, string> = {};
    if (!reply.url) throw new Error('Apps Script không trả link sheet');
    for (const t of reply.tabs ?? []) {
      if (t.gid !== undefined) links[t.user_id] = `${reply.url}#gid=${t.gid}`;
      else failed[t.user_id] = t.error ?? 'lỗi không rõ';
    }
    result = { status: 'done', at: new Date().toISOString(), url: reply.url, links, error: null, failed };
  } catch (e) {
    logger.error({ err: e, month }, 'payroll sheet export failed');
    result = { status: 'error', at: new Date().toISOString(), url: null, links: {}, error: e instanceof Error ? e.message : 'Không tạo được sheet', failed: {} };
  }
  await patchSnapshot(month, { sheet_export: result });
  return result;
}

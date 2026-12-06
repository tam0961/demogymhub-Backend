import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';

export type DriveSave = { status: 'none' } | { status: 'ok'; url: string } | { status: 'error'; error: string };

/** Copies a saved print template to the owner's Drive folder; never throws. */
export async function saveTemplateToDrive(name: string, html: string): Promise<DriveSave> {
  const row = await prisma.setting.findUnique({ where: { key: 'contract_drive' } });
  const cfg = { url: '', folderId: '', secret: '', ...((row?.value ?? {}) as { url?: string; folderId?: string; secret?: string }) };
  if (!cfg.url || !cfg.secret) return { status: 'none' };
  try {
    const res = await fetch(cfg.url, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ key: cfg.secret, action: 'save_contract', folder_id: cfg.folderId, name, mime: 'text/html', pdf: Buffer.from(html, 'utf8').toString('base64') }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Apps Script trả mã ${res.status}`);
    const j = (await res.json().catch(() => null)) as { ok?: boolean; url?: string; error?: string } | null;
    if (!j?.ok || !j.url) throw new Error(j?.error === 'key' ? 'Apps Script từ chối mã bí mật' : `Apps Script lỗi: ${j?.error ?? 'không rõ'}`);
    return { status: 'ok', url: j.url };
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'template drive save failed');
    return { status: 'error', error: e instanceof Error ? e.message : 'Không lưu được lên Drive' };
  }
}

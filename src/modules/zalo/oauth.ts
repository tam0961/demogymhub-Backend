import { createHash, randomBytes } from 'node:crypto';
import { redis } from '../../lib/redis';
import { getZns, saveZns } from './service';

const b64url = (b: Buffer) => b.toString('base64url');
const PREFIX = 'zns:oauth:';

export async function startOauth(redirectUri: string, userId: string): Promise<string> {
  const cfg = await getZns();
  if (!cfg.appId || !cfg.secretKey) throw new Error('APP_NOT_SET');
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = b64url(randomBytes(24));
  await redis.set(PREFIX + state, JSON.stringify({ verifier, userId, redirectUri }), 'EX', 600);
  const q = new URLSearchParams({ app_id: cfg.appId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: 'S256', state });
  return `https://oauth.zaloapp.com/v4/oa/permission?${q.toString()}`;
}

export interface OauthDone { userId: string; oaId: string }

export async function finishOauth(state: string, code: string, oaId: string): Promise<OauthDone> {
  const raw = await redis.getdel(PREFIX + state);
  if (!raw) throw new Error('Phiên liên kết đã hết hạn, hãy bấm Liên kết Zalo lại');
  const saved = JSON.parse(raw) as { verifier: string; userId: string };
  const cfg = await getZns();
  const res = await fetch('https://oauth.zaloapp.com/v4/oa/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', secret_key: cfg.secretKey },
    body: new URLSearchParams({ code, app_id: cfg.appId, grant_type: 'authorization_code', code_verifier: saved.verifier }),
  });
  const j = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; error?: number; error_name?: string; error_description?: string; message?: string };
  if (!j.access_token || !j.refresh_token) throw new Error(`Zalo từ chối: ${j.error_description ?? j.message ?? j.error_name ?? res.status}`);
  cfg.accessToken = j.access_token;
  cfg.refreshToken = j.refresh_token;
  if (oaId) cfg.oaId = oaId;
  cfg.authError = '';
  await saveZns(cfg);
  return { userId: saved.userId, oaId: cfg.oaId };
}

export async function unlinkZalo() {
  const cfg = await getZns();
  cfg.accessToken = '';
  cfg.refreshToken = '';
  cfg.oaId = '';
  cfg.authError = '';
  await saveZns(cfg);
}

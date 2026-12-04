import { afterEach, describe, expect, it, vi } from 'vitest';
import { getZns, publicZns, saveZns } from '../src/modules/zalo/service';
import { finishOauth, startOauth, unlinkZalo } from '../src/modules/zalo/oauth';

afterEach(() => vi.unstubAllGlobals());

describe('ZNS one-click link', () => {
  it('builds the permission url, exchanges the code once and can unlink', async () => {
    const cfg = await getZns();
    Object.assign(cfg, { appId: 'APP1', secretKey: 'SEC', accessToken: '', refreshToken: '', oaId: '' });
    await saveZns(cfg);
    const url = new URL(await startOauth('https://x.test/api/zalo/oauth/callback', 'user-1'));
    expect(url.origin + url.pathname).toBe('https://oauth.zaloapp.com/v4/oa/permission');
    expect(url.searchParams.get('app_id')).toBe('APP1');
    expect(url.searchParams.get('code_challenge')).toBeTruthy();
    const state = url.searchParams.get('state')!;

    let sent: URLSearchParams | undefined;
    vi.stubGlobal('fetch', async (_u: string, init?: { body?: URLSearchParams }) => {
      sent = init?.body;
      return { status: 200, json: async () => ({ access_token: 'AT', refresh_token: 'RT' }) };
    });
    const done = await finishOauth(state, 'CODE', 'OA9');
    expect(done).toEqual({ userId: 'user-1', oaId: 'OA9' });
    expect(sent?.get('grant_type')).toBe('authorization_code');
    expect(sent?.get('code_verifier')).toBeTruthy();
    const linked = publicZns(await getZns());
    expect(linked.linked).toBe(true);
    expect(linked.oa_id).toBe('OA9');
    await expect(finishOauth(state, 'CODE', 'OA9')).rejects.toThrow();

    await unlinkZalo();
    expect(publicZns(await getZns()).linked).toBe(false);
  });

  it('refuses to start without app id and secret', async () => {
    const cfg = await getZns();
    Object.assign(cfg, { appId: '', secretKey: '' });
    await saveZns(cfg);
    await expect(startOauth('https://x.test/cb', 'u')).rejects.toThrow('APP_NOT_SET');
  });
});

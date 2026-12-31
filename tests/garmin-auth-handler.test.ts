import { createHmac } from 'node:crypto';
import OAuth from 'oauth-1.0a';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handleGarminAuthRequest, readGarminConfig, signGarminRequest } from '../lib/garmin-auth.js';
import { fetchWithPinnedProxyDns } from '../lib/proxy-network.js';
import { GARMIN_SERVICE_URL } from '../shared/garmin-contract.js';

vi.mock('../lib/proxy-network.js', () => ({ fetchWithPinnedProxyDns: vi.fn() }));
const upstream = vi.mocked(fetchWithPinnedProxyDns);
const env = { GARMIN_ENABLED: 'true', GARMIN_SINGLE_PROCESS: 'true', GARMIN_CLIENT_ID: 'client',
  GARMIN_CONSUMER_KEY: 'consumer', GARMIN_CONSUMER_SECRET: 'sensitive', GARMIN_AUDIENCE: 'a+b', GARMIN_SERVICE_URL };
const config = readGarminConfig(env)!;
const credentials = { garmin_credentials: { email: '  unit@example.test ', password: ' pass word ' } };
const bearer = { access_token: 'synthetic-access', token_type: 'Bearer', expires_in: 3600 };
const pair = 'oauth_token=key&oauth_token_secret=secret&mfa_token=m%2B1';
const marker = '<title>Garmin SSO Portal</title>';
const success = () => Response.json({ responseStatus: { type: 'SUCCESSFUL' }, serviceTicketId: 'ticket+1' });
const required = (method = 'sms') => Response.json({ responseStatus: { type: 'MFA_REQUIRED' },
  customerMfaInfo: { mfaLastMethodUsed: method } }, { headers: { 'set-cookie': 'SESSION=rotated; Path=/; Secure' } });
const page = () => {
  const headers = new Headers({ 'content-type': 'text/html; charset=utf-8' });
  for (const cookie of ['SESSION=first; Path=/; Secure; HttpOnly', 'second=yes; Path=/mobile/api; Secure',
    'old=no; Path=/; Expires=Wed, 01 Jan 2020 00:00:00 GMT', 'other=no; Path=/other']) headers.append('Set-Cookie', cookie);
  return new Response(marker, { headers });
};
// Observed 2026-12-30: Garmin serves the preauthorized token pair as text/plain.
const tokens = (body = pair, type = 'text/plain; charset=utf-8') => new Response(body, { headers: { 'content-type': type } });
const exchange = (token_type = 'bearer') => Response.json({ ...bearer, token_type, refresh_token: 'never-return' });
function queue(...responses: Response[]) {
  for (const response of responses) upstream.mockResolvedValueOnce(response);
}
function auth(payload: Record<string, unknown> = credentials, signal = new AbortController().signal) {
  return handleGarminAuthRequest(payload, { url: 'https://local.test/api/proxy', headers: new Headers(), signal },
    config, Buffer.byteLength(JSON.stringify(payload)));
}
const verify = (challenge: string) => auth({ garmin_mfa: { challenge, code: '000123' } });
const cancel = (challenge: string) => auth({ garmin_cancel: { challenge } });
async function start(method = 'sms'): Promise<string> {
  queue(page(), required(method));
  const response = await auth();
  expect(response.status).toBe(202);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = await response.json();
  expect(body).toEqual({ kind: 'mfa', challenge: expect.stringMatching(/^[\w-]{43}$/),
    method: method === 'push' ? 'unknown' : method, expiresAt: Date.now() + 600_000 });
  return body.challenge;
}
beforeEach(() => {
  vi.useFakeTimers({ now: 1700000000000, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  upstream.mockReset();
  vi.spyOn(OAuth.prototype, 'getNonce').mockReturnValue('nonce');
});
afterEach(() => {
  vi.advanceTimersByTime(600_001);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('rejects incomplete, unpinned or placeholder configuration', () => {
  expect(config).toBeTruthy();
  for (const key of Object.keys(env)) {
    for (const value of [true, ' ', 'placeholder', 'your-client-id', 'bad\nvalue', 'a'.repeat(513)]) {
      expect(readGarminConfig({ ...env, [key]: value })).toBeNull();
    }
  }
  for (const url of ['http://mobile.integration.garmin.com/gcm/android', 'https://other.test/', GARMIN_SERVICE_URL + '/']) {
    expect(readGarminConfig({ ...env, GARMIN_SERVICE_URL: url })).toBeNull();
  }
});

it('rejects malformed actions before transport and never coerces strings', async () => {
  const challenge = 'a'.repeat(43);
  for (const payload of [{ garmin_credentials: null }, { garmin_credentials: { ...credentials.garmin_credentials, extra: true } },
    ...['', 'x@', 'x..y@example.test', 'x@example.test\r\nmore', 'a'.repeat(255) + '@example.test'].map(email => ({ garmin_credentials: { email, password: 'x' } })),
    ...['', 123, 'x'.repeat(1025), 'x'.repeat(8200)].map(password => ({ garmin_credentials: { email: 'a@b.co', password } })),
    ...[1234, '123', ' 1234', '１２３４', '12345678901'].map(code => ({ garmin_mfa: { challenge, code } })),
    { garmin_cancel: { challenge: 'bad' } }, { garmin_cancel: { challenge, extra: null } }, { garmin_token_refresh: {} }]) {
    const response = await auth(payload);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'invalid-input' });
  }
  expect(upstream).not.toHaveBeenCalled();
});

it('normalizes RFC 5849 section 3.4.1.3 parameters with the signer’s explicit OAuth version', () => {
  const signer = new OAuth({ consumer: config.consumer });
  const normalized = signer.getParameterString({ method: 'POST', url: 'http://example.com/request', data: {
    b5: '=%3D', a3: ['a', '2 q'], 'c@': '', a2: 'r b', c2: '',
  } }, { oauth_consumer_key: '9djdj82h48djs9d2', oauth_token: 'kkk9d7dh3k39sjv7', oauth_nonce: '7d8f3e4a',
    oauth_timestamp: 137131201, oauth_signature_method: 'HMAC-SHA1', oauth_version: '1.0' });
  expect(normalized).toBe('a2=r%20b&a3=2%20q&a3=a&b5=%3D%253D&c%40=&c2=&oauth_consumer_key=9djdj82h48djs9d2'
    + '&oauth_nonce=7d8f3e4a&oauth_signature_method=HMAC-SHA1&oauth_timestamp=137131201&oauth_token=kkk9d7dh3k39sjv7&oauth_version=1.0');
});

it('matches the published OAuth Core 1.0 photos vector and rejects duplicate signing parameters', () => {
  vi.spyOn(OAuth.prototype, 'getNonce').mockReturnValue('kllo9940pd9333jh');
  vi.spyOn(OAuth.prototype, 'getTimeStamp').mockReturnValue(1191242096);
  const consumer = { key: 'dpf43f3p2l4k3l03', secret: 'kd94hf93k423kf44' };
  const url = 'http://photos.example.net/photos?file=vacation.jpg&size=original';
  expect(signGarminRequest(consumer, 'GET', url, undefined, { key: 'nnch734d00sl2jdk', secret: 'pfkkdhi9sl3r4s00' }))
    .toContain('oauth_signature="tR3%2BTy81lMeYAr%2FFid0kMTYa%2FWM%3D"');
  expect(() => signGarminRequest(consumer, 'POST', url, new URLSearchParams('file=duplicate'))).toThrow();
});

it.each([false, true])('completes a signed ticket with scoped cookies (MFA: %s)', async mfa => {
  const handle = mfa ? await start() : '';
  if (!mfa) queue(page());
  queue(success(), tokens(), exchange());
  const response = await (mfa ? verify(handle) : auth());
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({ kind: 'authorized', ...bearer });
  const calls = upstream.mock.calls;
  expect(calls).toHaveLength(mfa ? 5 : 4);
  expect(calls[0]![0]).toBe('https://sso.garmin.com/mobile/sso/en/sign-in?clientId=client');
  expect(calls[1]![1]?.headers?.Cookie).toBe('second=yes; SESSION=first');
  expect(JSON.parse(String(calls[1]![1]?.body))).toEqual({ username: 'unit@example.test', password: ' pass word ', rememberMe: false });
  if (mfa) {
    expect(calls[2]![0]).toContain('/mobile/api/mfa/verifyCode?clientId=client&locale=en-US&service=');
    expect(calls[2]![1]?.headers?.Cookie).toBe('second=yes; SESSION=rotated');
    expect(JSON.parse(String(calls[2]![1]?.body))).toMatchObject({ mfaMethod: 'sms', mfaVerificationCode: '000123' });
    expect((await verify(handle)).status).toBe(410);
  }
  // Independently specified RFC 5849 normalized parameters for both wire requests.
  const common = 'oauth_consumer_key=consumer&oauth_nonce=nonce&oauth_signature_method=HMAC-SHA1&oauth_timestamp=1700000000';
  const query = 'accepts-mfa-tokens=true&login-url=https%3A%2F%2Fmobile.integration.garmin.com%2Fgcm%2Fandroid';
  const pre = 'https://connectapi.garmin.com/oauth-service/oauth/preauthorized';
  const post = 'https://connectapi.garmin.com/oauth-service/oauth/exchange/user/2.0';
  expect(calls.at(-2)![0]).toBe(`${pre}?ticket=ticket%2B1&login-url=https%3A%2F%2Fmobile.integration.garmin.com%2Fgcm%2Fandroid&accepts-mfa-tokens=true`);
  expect(calls.at(-1)![0]).toBe(post);
  expect(calls.at(-1)![1]?.body).toBe('audience=a%2Bb&mfa_token=m%2B1');
  for (const [index, method, url, normalized, key] of [
    [-2, 'GET', pre, `${query}&${common}&oauth_version=1.0&ticket=ticket%2B1`, 'sensitive&'],
    [-1, 'POST', post, `audience=a%2Bb&mfa_token=m%2B1&${common}&oauth_token=key&oauth_version=1.0`, 'sensitive&secret'],
  ] as const) {
    const base = `${method}&${encodeURIComponent(url)}&${encodeURIComponent(normalized)}`;
    const signature = createHmac('sha1', key).update(base).digest('base64');
    const options = calls.at(index)![1];
    expect(options?.method).toBe(method);
    expect(options?.headers?.Authorization).toContain(`oauth_signature="${encodeURIComponent(signature)}"`);
    expect(options?.headers).not.toHaveProperty('Cookie');
  }
});

it('accepts a form-encoded preauth response as well as text/plain', async () => {
  const handle = await start();
  queue(success(), tokens(pair, 'application/x-www-form-urlencoded'), exchange('Bearer'));
  const response = await verify(handle);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ kind: 'authorized', ...bearer });
});

it('permits only explicit wrong-code retries and consumes the third attempt', async () => {
  const handle = await start('email');
  for (const status of [422, 422, 410]) {
    queue(Response.json({ responseStatus: { type: 'INVALID_CODE' }, retryable: true }));
    const response = await verify(handle);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ code: status === 422 ? 'invalid-code' : 'expired' });
  }
  expect((await verify(handle)).status).toBe(410);
  expect(upstream).toHaveBeenCalledTimes(5);
});

it('continues after a retryable rejection, but consumes a challenge if the session expires', async () => {
  const first = await start();
  queue(Response.json({ responseStatus: { type: 'INVALID_CODE' }, retryable: true }), success(), tokens(), exchange());
  expect((await verify(first)).status).toBe(422);
  expect((await verify(first)).status).toBe(200);
  const second = await start();
  queue(Response.json({ responseStatus: { type: 'INVALID_CODE' }, retryable: true }, {
    headers: { 'set-cookie': 'SESSION=deleted; Path=/; Max-Age=0' },
  }));
  expect((await verify(second)).status).toBe(410);
  expect((await verify(second)).status).toBe(410);
});

it('does not guess a delivery method, supports idempotent cancel and expires actively', async () => {
  const unknown = await start('push');
  expect(await (await verify(unknown)).json()).toMatchObject({ code: 'unsupported-challenge' });
  expect((await verify(unknown)).status).toBe(410);
  const handle = await start();
  expect((await cancel(handle)).status).toBe(200);
  expect((await cancel(handle)).status).toBe(200);
  expect((await verify(handle)).status).toBe(410);
  const later = await start();
  vi.advanceTimersByTime(600_000);
  expect((await verify(later)).status).toBe(410);
  expect(upstream).toHaveBeenCalledTimes(6);
});

it('limits challenge storage and releases capacity on expiry', async () => {
  for (let n = 0; n < 64; n++) await start();
  queue(page(), required());
  const result = await auth();
  expect(result.status).toBe(503);
  expect(result.headers.get('retry-after')).toBe('60');
  vi.advanceTimersByTime(600_000);
  await start();
});

it('prevents concurrent verification and aborts in-flight work on cancel', async () => {
  const handle = await start();
  upstream.mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
    options?.signal?.addEventListener('abort', () => reject(new Error('cancelled')));
  }));
  const pending = verify(handle);
  expect((await verify(handle)).status).toBe(409);
  await cancel(handle);
  expect((await pending).status).toBe(410);
  expect(upstream).toHaveBeenCalledTimes(3);
});

it.each([0, 1, 2, 3, 4])('preserves 429 and stops at step %i', async step => {
  const responses = [page(), required(), success(), tokens(), exchange()];
  queue(...responses.slice(0, step), new Response('private', { status: 429, headers: { 'retry-after': '21' } }));
  let response = await auth();
  if (step >= 2) {
    const { challenge } = await response.json();
    response = await verify(challenge);
    expect((await verify(challenge)).status).toBe(410);
  }
  expect(response.status).toBe(429);
  expect(response.headers.get('retry-after')).toBe('21');
  expect(await response.json()).toMatchObject({ code: 'rate-limited' });
  expect(upstream).toHaveBeenCalledTimes(step + 1);
});

it('distinguishes definitive rejection from unsupported steps and malformed responses', async () => {
  queue(page(), Response.json({ responseStatus: { type: 'INVALID_CREDENTIALS' } }));
  const rejection = await auth();
  expect(rejection.status).toBe(401);
  expect(await rejection.json()).toMatchObject({ code: 'invalid-credentials' });
  for (const sequence of [
    [Response.redirect('https://sso.garmin.com/')], [new Response(marker, { headers: { 'content-type': 'text/html' } })],
    [new Response(marker, { headers: { 'content-type': 'text/html', 'set-cookie': 'locale=en; Path=/' } })],
    [new Response('captcha', { headers: { 'content-type': 'text/html' } })],
    [page(), new Response('<html>')], [page(), new Response('{', { headers: { 'content-type': 'application/json' } })],
    [page(), Response.json({ responseStatus: { type: 'SUCCESSFUL' } })], [page(), Response.json({ responseStatus: { type: 'CAPTCHA' } })],
    [page(), Response.json({ responseStatus: { type: 'SUCCESSFUL' }, serviceTicketId: 'x'.repeat(262144) })],
    ...['oauth_token=x', 'oauth_token_secret=y', pair + '&oauth_token=again'].map(value => [page(), success(), tokens(value)]),
    ...[{ access_token: '' }, { token_type: 'Other' }, { token_type: null },
      ...[undefined, 0, -1, '1', 1.2, Number.MAX_SAFE_INTEGER].map(expires_in => ({ expires_in }))]
      .map(change => [page(), success(), tokens(), Response.json({ ...bearer, ...change })]),
  ]) {
    upstream.mockReset();
    queue(...sequence);
    expect([422, 502]).toContain((await auth()).status);
    expect(upstream).toHaveBeenCalledTimes(sequence.length);
  }
});

it('enforces caller cancellation, 15s step and 45s operation deadlines', async () => {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  for (const delay of [0, 15_000, 45_000]) {
    upstream.mockReset().mockImplementation((_url, options) => new Promise((resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      if (delay === 45_000) {
        const response = [page(), success(), tokens(), exchange()][upstream.mock.calls.length - 1]!;
        setTimeout(() => resolve(response), 12_000);
      }
    }));
    const controller = new AbortController();
    const pending = auth(credentials, controller.signal);
    if (!delay) controller.abort();
    await vi.advanceTimersByTimeAsync(delay);
    expect((await pending).status).toBe(502);
    expect(upstream).toHaveBeenCalledTimes(delay === 45_000 ? 4 : 1);
  }
});

it('keeps identities, cookies, provider messages, tickets and secrets out of logs and errors', async () => {
  const spies = (['debug', 'log', 'info', 'warn', 'error'] as const).map(level => vi.spyOn(console, level).mockImplementation(() => {}));
  queue(page(), success(), tokens(), exchange(), page(), success(), tokens(), new Response('sensitive', { status: 503 }));
  expect((await auth()).status).toBe(200);
  const failure = await auth();
  expect(failure.status).toBe(503);
  upstream.mockRejectedValueOnce(new Error('sensitive'));
  for (const response of [failure, await auth()]) {
    expect(await response.json()).toEqual({ code: 'upstream-failure', error: 'upstream-failure' });
  }
  for (const spy of spies) expect(spy).not.toHaveBeenCalled();
});

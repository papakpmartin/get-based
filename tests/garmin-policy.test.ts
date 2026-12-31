import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import https from 'node:https';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handler } from '../api/proxy.js';
import { handleDevApiProxy } from '../lib/dev-api-proxy.js';
import { fetchWithPinnedProxyDns } from '../lib/proxy-network.js';
import { validateGarminDataRequest } from '../lib/proxy-policy.js';
import { enforceProxyRateLimit } from '../lib/proxy-rate-limit.js';
import { GARMIN_SERVICE_URL, garminProfileUrl, garminSummaryUrl } from '../shared/garmin-contract.js';
import { applyGarminConfigured } from '../js/wearable-adapters.js';
import { fetchGarminDailyRange } from '../js/wearables-garmin.js';

const gate = vi.hoisted(() => ({ reviewed: true }));
vi.mock('../shared/garmin-contract.js', async original => {
  const contract = await original<typeof import('../shared/garmin-contract.js')>();
  return { ...contract, get GARMIN_CONTRACT_VERSION() { return gate.reviewed ? 'summary-v1' : contract.GARMIN_CONTRACT_VERSION; } };
});
vi.mock('../lib/proxy-network.js', () => ({ fetchWithPinnedProxyDns: vi.fn() }));
vi.mock('../lib/proxy-rate-limit.js', () => ({ enforceProxyRateLimit: vi.fn(), getProxyRateLimitSubject: () => 'local' }));
const upstream = vi.mocked(fetchWithPinnedProxyDns);
const limiter = vi.mocked(enforceProxyRateLimit);
const env = {
  GARMIN_ENABLED: 'true', GARMIN_SINGLE_PROCESS: 'true', GARMIN_CLIENT_ID: 'private-id',
  GARMIN_CONSUMER_KEY: 'private-key', GARMIN_CONSUMER_SECRET: 'private-secret',
  GARMIN_AUDIENCE: 'operator', GARMIN_SERVICE_URL,
};
const config = { wearable_runtime_config: true };
const headers = { Accept: 'application/json', Authorization: 'Bearer synthetic' };
const profile = { url: garminProfileUrl(), method: 'GET', headers };
const day = '2024-02-29';
const summary = { ...profile, url: garminSummaryUrl('A_b-1', day) };
const local = 'http://localhost:8080';
function prod(payload: unknown, host = local, origin = host) {
  return handler(new Request(`${host}/api/proxy`, { method: 'POST', headers: { origin }, body: JSON.stringify(payload) }));
}
function dev(payload: unknown, host = local, origin = host): Promise<Response> {
  return new Promise(resolve => {
    const req = Object.assign(new EventEmitter(), { method: 'POST', url: '/api/proxy', socket: { remoteAddress: '127.0.0.1' },
      headers: { host: new URL(host).host, origin, 'x-forwarded-host': 'untrusted.example', 'x-forwarded-proto': 'https' } });
    let init: ResponseInit;
    const res = Object.assign(new EventEmitter(), {
      writeHead(status: number, headers: Record<string, string>) { init = { status, headers }; },
      end(body?: string) { resolve(new Response(body ?? null, init)); },
    });
    handleDevApiProxy(req as unknown as IncomingMessage, res as unknown as ServerResponse, { corsHeaders: () => ({}) });
    req.emit('data', Buffer.from(JSON.stringify(payload)));
    req.emit('end');
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T00:00:00Z') });
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.stubEnv('GETBASED_OPERATED_RELAY', '');
  vi.stubEnv('VERCEL_PROJECT_PRODUCTION_URL', '');
  gate.reviewed = true;
  upstream.mockReset();
  limiter.mockReset().mockResolvedValue({ limited: false, retryAfterSeconds: 0, scope: 'instance' });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe.each([{ name: 'production', send: prod }, { name: 'dev', send: dev }])('$name Garmin boundary', ({ send }) => {
  it('requires source approval and operator config; publishes only a boolean', async () => {
    const result = await (await send(config)).json();
    expect(result.configured.garmin).toBe(true);
    expect(result.overrides).not.toHaveProperty('garmin');
    expect(JSON.stringify(result)).not.toContain('private');
    for (const reviewed of [false, true]) {
      gate.reviewed = reviewed;
      if (reviewed) vi.stubEnv('GARMIN_SINGLE_PROCESS', 'false');
      expect((await (await send(config)).json()).configured.garmin).toBe(false);
      for (const action of [profile, { garmin_credentials: null }, { garmin_mfa: null }]) {
        const response = await send(action);
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ code: 'deployment-unavailable' });
      }
    }
    expect(upstream).not.toHaveBeenCalled();
  });
  it('denies official, preview, operated and cross-origin callers', async () => {
    expect((await send(profile, local, 'https://other.example')).status).toBe(403);
    for (const host of ['http://app.getbased.health', 'http://preview.vercel.app', local]) {
      vi.stubEnv('VERCEL_PROJECT_PRODUCTION_URL', host.includes('preview') ? 'get-based.vercel.app' : '');
      vi.stubEnv('GETBASED_OPERATED_RELAY', host === local ? '1' : '');
      expect((await (await send(config, host)).json()).configured.garmin).toBe(false);
      for (const action of [summary, { garmin_mfa: null }, { garmin_cancel: null }, { garmin_credentials: null }]) {
        const response = await send(action, host);
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: 'SELF_HOST_ONLY_PROVIDER' });
      }
    }
    expect(upstream).not.toHaveBeenCalled();
  });
  it('charges once and rejects mixed, null, retired and stray operations', async () => {
    const actions = [{ garmin_credentials: null }, { garmin_mfa: null, garmin_cancel: null },
      { ...profile, garmin_token_refresh: null }, { garmin_token_refresh: {} }, { ...config, garmin_credentials: null },
      { garmin_cancel: {}, extra: true }, { garmin_mfa: null, url: '' }];
    for (const payload of actions) expect((await send(payload)).status).toBe(400);
    expect(limiter).toHaveBeenCalledTimes(actions.length);
    limiter.mockResolvedValueOnce({ limited: true, retryAfterSeconds: 17, scope: 'instance' });
    const result = await send(profile);
    expect(result.status).toBe(429);
    expect(result.headers.get('retry-after')).toBe('17');
    expect(upstream).not.toHaveBeenCalled();
  });
  it('dispatches login and permits local cancellation even after disabling', async () => {
    const login = { garmin_credentials: { email: 'a@example.test', password: 'synthetic' } };
    upstream.mockResolvedValueOnce(new Response('<title>Garmin SSO Portal</title>', {
      headers: { 'content-type': 'text/html', 'set-cookie': 'SESSION=synthetic; Path=/; Secure' },
    })).mockResolvedValueOnce(Response.json({ responseStatus: { type: 'MFA_REQUIRED' }, customerMfaInfo: { mfaLastMethodUsed: 'sms' } }));
    const response = await send(login);
    expect(response.status).toBe(202);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const { challenge } = await response.json();
    vi.stubEnv('GARMIN_ENABLED', 'false');
    expect((await send({ garmin_cancel: { challenge } })).status).toBe(200);
    vi.stubEnv('GARMIN_ENABLED', 'true');
    expect((await send({ garmin_mfa: { challenge, code: '0012' } })).status).toBe(410);
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(limiter).toHaveBeenCalledTimes(3);
  });
  it('relays only canonical GETs and returns strict projections or a bodyless daily 204', async () => {
    expect(profile.url).toBe('https://connectapi.garmin.com/userprofile-service/socialProfile');
    expect(summary.url).toBe('https://connectapi.garmin.com/usersummary-service/usersummary/daily/A_b-1?calendarDate=2024-02-29');
    for (const [request, data] of [[profile, { profileId: 7, displayName: 'A_b-1' }],
      [summary, { calendarDate: day, totalSteps: 0 }]] as const) {
      upstream.mockResolvedValueOnce(Response.json({ ...data, private: 'secret' }));
      const result = await send(request);
      expect(result.headers.get('cache-control')).toBe('no-store');
      expect(await result.json()).toEqual(data);
      expect(upstream).toHaveBeenLastCalledWith(request.url, expect.objectContaining({ method: 'GET', headers, redirect: 'manual' }));
    }
    upstream.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const empty = await send(summary);
    expect(empty.status).toBe(204);
    expect(empty.body).toBeNull();
    expect(empty.headers.get('cache-control')).toBe('no-store');
  });
  it('rejects noncanonical URLs, headers and methods without fetching', async () => {
    const urls = [
      'https://connectapi.garmin.com/userprofile-service/userprofile',
      'https://connectapi.garmin.com/usersummary-service/usersummary/A_b-1?calendarDate=2024-02-29',
      profile.url.replace('socialProfile', 'socialprofile'),
      summary.url.replace('/daily/', '/Daily/'), summary.url.replace('/daily/', '/weekly/'),
      summary.url.replace('A_b-1?', 'A_b-1/extra?'),
      summary.url + '#', summary.url + '&calendarDate=' + day, summary.url + '&x=1',
      summary.url.replace(day, '2023-02-29'), summary.url.replace(day, '2099-01-01'), summary.url.replace('A_b-1', 'a/b'),
      summary.url.replace('A_b-1', '%41'), profile.url + '/', profile.url.replace('.com', '.com:443'),
      profile.url.replace('.com', '.com.'), profile.url.replace('https:', 'http:'), profile.url.replace('//', '//a@'),
      'https://SSO.garmin.com./mobile/api/login', 'https://connectapi.garmin.com/oauth-service/oauth/preauthorized'];
    for (const change of [...urls.map(url => ({ url })), { method: undefined }, { method: 'POST' }, { body: null },
      { proxy_purpose: 'public-page' }, ...['NK', 'Cookie', 'User-Agent', 'Referer', 'Accept-Language'].map(key => ({ headers: { ...headers, [key]: 'x' } })),
      ...['Bearer ', 'Bearer a b', 'Bearer a\u0001', 'Bearer ' + 'a'.repeat(8193), ['Bearer a']].map(Authorization => ({ headers: { ...headers, Authorization } }))]) {
      const payload = { ...profile, ...change };
      expect(validateGarminDataRequest(payload).ok).toBe(false);
      expect((await send(payload)).status).toBe(400);
    }
    expect(upstream).not.toHaveBeenCalled();
  });
  it('preserves provider failures and only safe cooldowns', async () => {
    for (const status of [401, 403, 429, 500, 503]) {
      upstream.mockResolvedValueOnce(new Response('private', { status, headers: {
        'retry-after': new Date(Date.now() + 32_000).toUTCString(), 'x-private': 'private',
      } }));
      const result = await send(profile);
      expect(result.status).toBe(status);
      expect(result.headers.get('retry-after')).toBe([429, 503].includes(status) ? '32' : null);
      expect(result.headers.has('x-private')).toBe(false);
      expect(await result.text()).not.toContain('private');
    }
    upstream.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '-2' } }));
    expect((await send(profile)).headers.has('retry-after')).toBe(false);
  });
});

it('rejects invalid data, incomplete identity, streams, redirects and oversized responses', async () => {
  for (const [request, responses] of [
    [profile, [new Response(null, { status: 204 }), Response.json({ displayName: 'name' }), Response.json({ profileId: 1, displayName: '..' })]],
    [summary, [Response.json({ calendarDate: day, totalSteps: '1' }), Response.json({ calendarDate: day, totalSteps: 200001 }),
      Response.json({ calendarDate: '2024-02-28', totalSteps: 1 }), Response.json([]), Response.json({}),
      Response.json({ error: true, calendarDate: day, totalSteps: 1 }), new Response('<html>'),
      new Response('{}', { headers: { 'content-type': 'text/event-stream' } }), Response.json({ calendarDate: day, totalSteps: 1, extra: 'x'.repeat(1048576) }),
      Response.redirect(profile.url)]],
  ] as const) for (const response of responses) {
    upstream.mockResolvedValueOnce(response);
    const result = await prod(request);
    expect(result.status).toBe(502);
    expect(await result.json()).toEqual({ code: 'contract-failure', error: 'contract-failure' });
  }
});

it.each([
  ['404', () => new Response('private response', { status: 404 }), 'permanent-failure'],
  ['wrong MIME', () => new Response('{}'), 'contract-failure'],
  ['invalid JSON', () => new Response('{', { headers: { 'content-type': 'application/json' } }), 'contract-failure'],
  ['wrong date', () => Response.json({ calendarDate: '2024-02-28', totalSteps: 42 }), 'contract-failure'],
] as const)('does not retry a daily %s through the actual relay', async (_name, badResponse, code) => {
  vi.useRealTimers(); vi.useFakeTimers({ now: new Date('2026-12-01T00:00:00Z') });
  localStorage.clear(); applyGarminConfigured(true);
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_url, init) => prod(JSON.parse(String(init?.body)))));
  upstream.mockResolvedValueOnce(Response.json({ profileId: 7, displayName: 'A_b-1' }))
    .mockResolvedValueOnce(badResponse()).mockResolvedValueOnce(Response.json({ calendarDate: day, totalSteps: 42 }));
  const context = { signal: new AbortController().signal, retries: 3, token: async () => 'synthetic', check: () => {},
    accountId: 7, commit: vi.fn(async () => {}) };
  const result = expect(fetchGarminDailyRange(context, day, day)).rejects.toMatchObject({ code });
  await vi.advanceTimersByTimeAsync(10_000);
  await result;
  expect(upstream.mock.calls.filter(([url]) => url === summary.url)).toHaveLength(1);
  expect(context.commit).not.toHaveBeenCalled();
  expect(context.retries).toBe(3);
});

it('blocks generic redirects into reserved services on production and dev', async () => {
  const generic = { url: 'https://public.example/', method: 'GET' };
  upstream.mockResolvedValueOnce(Response.redirect(profile.url));
  const blocked = await prod(generic);
  expect(blocked.status).toBe(502);
  expect(await blocked.json()).toEqual({ error: 'Proxy redirect target not allowed' });
  expect(upstream).toHaveBeenCalledTimes(1);
  const request = vi.spyOn(https, 'request').mockImplementation((_url, _options, callback) => {
    const response = { statusCode: 302, headers: { location: 'https://sso.garmin.com./' } };
    return Object.assign(new EventEmitter(), { end: () => callback?.(response as IncomingMessage) }) as unknown as ReturnType<typeof https.request>;
  });
  expect((await dev(generic)).status).toBe(403);
  expect(request).toHaveBeenCalledTimes(1);
});

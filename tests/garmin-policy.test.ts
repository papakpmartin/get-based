import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import https from 'node:https';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handler } from '../api/proxy.js';
import { handleDevApiProxy } from '../lib/dev-api-proxy.js';
import { fetchWithPinnedProxyDns } from '../lib/proxy-network.js';
import { PROXY_ALLOWED_URL_PREFIXES, validateGarminDataRequest } from '../lib/proxy-policy.js';
import { enforceProxyRateLimit } from '../lib/proxy-rate-limit.js';
import {
  GARMIN_SERVICE_URL, garminDailySummariesUrl, garminHeartRateDayUrl, garminHrvRangeUrl, garminProfileUrl,
  garminSleepDayUrl, garminSummaryUrl, garminWeightRangeUrl, hasGarminSummary, type GarminContractVersion,
} from '../shared/garmin-contract.js';
import { applyGarminConfigured } from '../js/wearable-adapters.js';
import { fetchGarminDailyRange } from '../js/wearables-garmin.js';

const gate = vi.hoisted(() => ({ reviewed: true, version: 'summary-v3' as GarminContractVersion }));
vi.mock('../shared/garmin-contract.js', async original => {
  const contract = await original<typeof import('../shared/garmin-contract.js')>();
  return { ...contract, get GARMIN_CONTRACT_VERSION() { return gate.reviewed ? gate.version : contract.GARMIN_CONTRACT_VERSION; } };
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
const startDay = '2024-02-28';
const today = '2026-12-01';
const summary = { ...profile, url: garminSummaryUrl('A_b-1', day) };
const summaries = { ...profile, url: garminDailySummariesUrl(startDay, day) };
const hrv = { ...profile, url: garminHrvRangeUrl(startDay, day) };
const weight = { ...profile, url: garminWeightRangeUrl(startDay, day) };
const sleep = { ...profile, url: garminSleepDayUrl('A_b-1', day) };
const heartRate = { ...profile, url: garminHeartRateDayUrl('A_b-1', day) };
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
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${today}T00:00:00Z`) });
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.stubEnv('GETBASED_OPERATED_RELAY', '');
  vi.stubEnv('VERCEL_PROJECT_PRODUCTION_URL', '');
  gate.reviewed = true;
  gate.version = 'summary-v3';
  upstream.mockReset();
  limiter.mockReset().mockResolvedValue({ limited: false, retryAfterSeconds: 0, scope: 'instance' });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('Garmin contract', () => {
  it('recognizes only summary-v3 at runtime', () => {
    expect(hasGarminSummary('summary-v3')).toBe(true);
    for (const version of ['disabled', 'summary-v1', 'summary-v2', undefined, 2, ['summary-v3']]) {
      expect(hasGarminSummary(version as GarminContractVersion)).toBe(false);
    }
  });
  it('builds canonical range URLs and permits exactly 365 inclusive days', () => {
    expect(garminDailySummariesUrl('2024-01-01', '2024-12-30')).toBe(
      'https://connectapi.garmin.com/usersummary-service/v2/dailysummaries?startDate=2024-01-01&endDate=2024-12-30');
    expect(garminHrvRangeUrl('2024-01-01', '2024-12-30')).toBe('https://connectapi.garmin.com/hrv-service/hrv/daily/2024-01-01/2024-12-30');
    expect(garminWeightRangeUrl('2024-01-01', '2024-12-30')).toBe(
      'https://connectapi.garmin.com/weight-service/weight/dateRange?startDate=2024-01-01&endDate=2024-12-30');
    expect(PROXY_ALLOWED_URL_PREFIXES).toContain('https://connectapi.garmin.com/weight-service/');
    for (const build of [garminDailySummariesUrl, garminHrvRangeUrl, garminWeightRangeUrl]) {
      expect(() => build(day, day)).not.toThrow();
      for (const [start, end] of [[day, startDay], ['2024-01-01', '2024-12-31'], ['2023-02-29', day], [startDay, '2024-02-30']] as const) {
        expect(() => build(start, end)).toThrow(new RangeError('Invalid Garmin day range'));
      }
    }
  });
  it('builds canonical wellness URLs with a validated display-name segment', () => {
    expect(sleep.url).toBe('https://connectapi.garmin.com/wellness-service/wellness/dailySleepData/A_b-1?date=2024-02-29&nonSleepBufferMinutes=60');
    expect(heartRate.url).toBe('https://connectapi.garmin.com/wellness-service/wellness/dailyHeartRate/A_b-1?date=2024-02-29');
    for (const build of [garminSleepDayUrl, garminHeartRateDayUrl]) {
      expect(() => build('A_b-1', '2023-02-29')).toThrow(RangeError);
      for (const name of ['A/B', 'A B', 'A%2FB', '%41_b-1', '']) expect(() => build(name, day)).toThrow(RangeError);
    }
  });
  it('rejects Garmin endpoint paths on other hosts', () => {
    for (const { url } of [summaries, hrv, weight, sleep, heartRate]) {
      expect(validateGarminDataRequest({ ...profile, url: url.replace('connectapi.garmin.com', 'other.example') }).ok).toBe(false);
    }
  });
});

it.each(['disabled', 'summary-v1', 'summary-v2', 'summary-v3'] as const)('gates adapter metadata and client reads for %s', async version => {
  gate.version = version;
  vi.resetModules();
  const { adapterById, applyGarminConfigured } = await import('../js/wearable-adapters.js');
  const { fetchGarminDailyRange } = await import('../js/wearables-garmin.js');
  localStorage.clear();
  applyGarminConfigured(true);
  const enabled = version === 'summary-v3';
  const metadata = adapterById('garmin')?.metrics;
  if (enabled) expect(metadata).toMatchObject({ hr_avg: { field: 'averageHeartRate' }, weight: { field: 'weightKg' } });
  else expect(metadata).toEqual({});
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ profileId: 8, displayName: 'A_b-1' }));
  vi.stubGlobal('fetch', fetch);
  const context = { signal: new AbortController().signal, retries: 0, token: async () => 'synthetic', check: () => {},
    accountId: 7, commit: vi.fn(async () => {}) };
  await expect(fetchGarminDailyRange(context, day, day)).rejects.toMatchObject({
    code: enabled ? 'account-mismatch' : 'deployment-unavailable',
  });
  expect(fetch).toHaveBeenCalledTimes(enabled ? 1 : 0);
});

describe.each([{ name: 'production', send: prod }, { name: 'dev', send: dev }])('$name Garmin boundary', ({ send }) => {
  it.each(['disabled', 'summary-v1', 'summary-v2'] as const)('rejects extended requests under %s and preserves legacy request handling', async version => {
    gate.version = version;
    expect((await (await send(config)).json()).configured.garmin).toBe(false);
    for (const request of [summaries, hrv, weight, sleep, heartRate]) {
      const result = await send(request);
      expect(result.status).toBe(400);
      expect(await result.json()).toMatchObject({ code: 'invalid-input' });
    }
    expect(validateGarminDataRequest(profile)).toMatchObject({ ok: true, kind: 'profile' });
    for (const request of [profile, summary]) {
      const result = await send(request);
      expect(result.status).toBe(503);
      expect(await result.json()).toMatchObject({ code: 'deployment-unavailable' });
    }
    expect(upstream).not.toHaveBeenCalled();
  });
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
    expect(validateGarminDataRequest(profile)).toEqual({ ok: true, url: profile.url, headers, kind: 'profile', day: null });
    expect(validateGarminDataRequest(summary)).toEqual({ ok: true, url: summary.url, headers, kind: 'summary-day', day });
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
  it('routes and strictly projects the five summary-v3 request kinds', async () => {
    const cases = [
      { request: summaries, kind: 'summaries-range', requestedDay: null, upstreamData: { data: [
        { calendarDate: day, movement: { steps: { value: 200_000, extra: true } },
          heartRate: { restingValue: 56, minValue: 44, maxValue: 150.5 },
          stress: { avgLevel: 30.5, maxLevel: 90, highStressDurationInMillis: 1_500 }, private: true },
        { calendarDate: startDay, movement: { steps: { value: 0 } }, heartRate: null, stress: { avgLevel: null } },
      ], private: true }, projected: { days: [
        { calendarDate: startDay, steps: 0, restingHeartRate: null, minHeartRate: null, maxHeartRate: null, avgStressLevel: null, highStressSeconds: null },
        { calendarDate: day, steps: 200_000, restingHeartRate: 56, minHeartRate: 44, maxHeartRate: 150.5, avgStressLevel: 30.5, highStressSeconds: 1.5 },
      ] } },
      { request: hrv, kind: 'hrv-range', requestedDay: null, upstreamData: { hrvSummaries: [
        { calendarDate: day, lastNightAvg: 57.26, weeklyAvg: 55, status: 'BALANCED' }, { calendarDate: startDay, lastNightAvg: null },
      ], private: true }, projected: { days: [{ calendarDate: startDay, lastNightAvg: null }, { calendarDate: day, lastNightAvg: 57.3 }] } },
      { request: weight, kind: 'weight-range', requestedDay: null, upstreamData: { dailyWeightSummaries: [
        { summaryDate: day, latestWeight: { calendarDate: day, weight: 74_235.5, bodyFat: 18.36, muscleMass: 53.64,
          boneMass: 3.06, visceralFat: 7.24, bodyWater: 60, bmi: 24, metabolicAge: 36, private: true } },
        { summaryDate: startDay, allWeightMetrics: [{ weight: 500_000 }, { weight: 20_000, bodyFat: 0,
          muscleMass: null, visceralFat: 0 }] },
      ], totalAverage: { weight: 80_000 } }, projected: { days: [
        { calendarDate: startDay, weightKg: 20, bodyFatPct: 0, muscleMassKg: null, boneMassKg: null, visceralFat: 0 },
        { calendarDate: day, weightKg: 74.24, bodyFatPct: 18.4, muscleMassKg: 53.6, boneMassKg: 3.1, visceralFat: 7.2 },
      ] } },
      { request: sleep, kind: 'sleep-day', requestedDay: day, upstreamData: { dailySleepDTO: {
        sleepTimeSeconds: 25_200.6, deepSleepSeconds: 3_600.1, lightSleepSeconds: 18_000, remSleepSeconds: 3_600, awakeSleepSeconds: null,
        avgHeartRate: 55.5, averageRespirationValue: 14.26, sleepScores: { overall: { value: 81, private: true } },
      }, sleepLevels: [{ private: true }] }, projected: { day: {
        calendarDate: day, totalSeconds: 25_200.6, deepSeconds: 3_600.1, lightSeconds: 18_000, remSeconds: 3_600,
        awakeSeconds: null, avgHeartRate: 55.5, breathingRate: 14.3, score: 81,
      } } },
      { request: heartRate, kind: 'heart-rate-day', requestedDay: day, upstreamData: {
        restingHeartRate: 55, minHeartRate: 50, maxHeartRate: 90, calendarDate: day,
        heartRateValues: [[1_700_000_000_000, 56], [1_700_000_060_000, null], [1_700_000_120_000, 61], [1_700_000_180_000, 62]],
      }, projected: { day: { calendarDate: day, restingHeartRate: 55, minHeartRate: 50, maxHeartRate: 90, averageHeartRate: 59.7 } } },
    ];
    for (const { request, kind, requestedDay, upstreamData, projected } of cases) {
      expect(validateGarminDataRequest(request)).toEqual({ ok: true, url: request.url, headers, kind, day: requestedDay });
      upstream.mockResolvedValueOnce(Response.json(upstreamData));
      const result = await send(request);
      expect(result.status).toBe(200);
      expect(result.headers.get('cache-control')).toBe('no-store');
      expect(result.headers.get('access-control-allow-origin')).toBe(local);
      expect(await result.json()).toEqual(projected);
      expect(upstream).toHaveBeenLastCalledWith(request.url, expect.objectContaining({ method: 'GET', headers, redirect: 'manual' }));
    }
  });
  it('rejects tomorrow and ranges crossing UTC today before fetching', async () => {
    const tomorrow = '2026-12-02';
    for (const build of [garminDailySummariesUrl, garminHrvRangeUrl, garminWeightRangeUrl]) {
      expect(validateGarminDataRequest({ ...profile, url: build('2026-11-30', today) }).ok).toBe(true);
      for (const start of [today, tomorrow]) {
        const result = await send({ ...profile, url: build(start, tomorrow) });
        expect(result.status).toBe(400);
        expect(await result.json()).toMatchObject({ code: 'invalid-input' });
      }
    }
    for (const build of [garminSummaryUrl, garminSleepDayUrl, garminHeartRateDayUrl]) {
      expect(validateGarminDataRequest({ ...profile, url: build('A_b-1', today) }).ok).toBe(true);
      const result = await send({ ...profile, url: build('A_b-1', tomorrow) });
      expect(result.status).toBe(400);
      expect(await result.json()).toMatchObject({ code: 'invalid-input' });
    }
    expect(upstream).not.toHaveBeenCalled();
  });
  it('uses the requested heart-rate day only when the provider date is absent or null', async () => {
    for (const date of [{}, { calendarDate: null }]) {
      upstream.mockResolvedValueOnce(Response.json({ ...date, restingHeartRate: 55, private: 'secret' }));
      const result = await send(heartRate);
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ day: { calendarDate: day, restingHeartRate: 55,
        minHeartRate: null, maxHeartRate: null, averageHeartRate: null } });
    }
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
      'https://SSO.garmin.com./mobile/api/login', 'https://connectapi.garmin.com/oauth-service/oauth/preauthorized',
      summaries.url.replace(/\?.+/, `?endDate=${day}&startDate=${startDay}`),
      summaries.url.replace(/\?.+/, `?startDate=${day}&endDate=${startDay}`),
      summaries.url.replace(/\?.+/, '?startDate=2024-01-01&endDate=2024-12-31'),
      summaries.url.replace('dailysummaries', 'dailySummaries'), summaries.url + `&endDate=${day}`,
      summaries.url.replace('startDate=2024', 'startDate=%32024'), summaries.url.replace(day, '2024-02-30'),
      hrv.url.replace(`${startDay}/${day}`, `${day}/${startDay}`), hrv.url.replace(`${startDay}/${day}`, '2024-01-01/2024-12-31'),
      hrv.url + '/extra', hrv.url + '?x=1', hrv.url.replace(day, '2024-02-30'),
      weight.url.replace(/\?.+/, `?endDate=${day}&startDate=${startDay}`),
      weight.url.replace(/\?.+/, `?startDate=${day}&endDate=${startDay}`),
      weight.url.replace(/\?.+/, '?startDate=2024-01-01&endDate=2024-12-31'),
      weight.url.replace('dateRange', 'daterange'), weight.url.replace('startDate', 'startdate'),
      weight.url.replace('startDate=2024', 'startDate=%32024'), weight.url.replace(day, '2024-02-30'),
      weight.url + `&endDate=${day}`, weight.url + '&x=1', weight.url.split('?')[0]!,
      weight.url.replace('/dateRange', '/day'),
      sleep.url.replace(/\?.+/, `?nonSleepBufferMinutes=60&date=${day}`), sleep.url.replace('=60', '=120'),
      sleep.url.replace('dailySleepData', 'dailysleepdata'), sleep.url.replace('/wellness-service/', '/sleep-service/'),
      heartRate.url.replace('dailyHeartRate', 'dailyHeartrate'), heartRate.url.replace('A_b-1', '%41_b-1'),
      ...[summaries, hrv, weight, sleep, heartRate].flatMap(({ url }) => [
        url.replace('https:', 'http:'), url + '#extra',
      ]),
    ];
    for (const change of [...urls.map(url => ({ url })), { method: undefined }, { method: 'POST' }, { body: null },
      { proxy_purpose: 'public-page' }, ...['NK', 'Cookie', 'User-Agent', 'Referer', 'Accept-Language'].map(key => ({ headers: { ...headers, [key]: 'x' } })),
      ...['Bearer ', 'Bearer a b', 'Bearer a\u0001', 'Bearer ' + 'a'.repeat(8193), ['Bearer a']].map(Authorization => ({ headers: { ...headers, Authorization } }))]) {
      const payload = { ...profile, ...change };
      expect(validateGarminDataRequest(payload).ok).toBe(false);
      expect((await send(payload)).status).toBe(400);
    }
    expect(upstream).not.toHaveBeenCalled();
  });
  it('returns empty projections for supported no-data responses', async () => {
    const noHeartRate = { day: { calendarDate: day, restingHeartRate: null, minHeartRate: null, maxHeartRate: null, averageHeartRate: null } };
    for (const [request, upstreamData, projected] of [
      [summaries, {}, { days: [] }], [summaries, { data: null }, { days: [] }],
      [hrv, { hrvSummaries: [] }, { days: [] }], [sleep, {}, { day: null }],
      [weight, {}, { days: [] }], [weight, { dailyWeightSummaries: null }, { days: [] }],
      [weight, { dailyWeightSummaries: [
        { summaryDate: startDay, latestWeight: null, allWeightMetrics: null },
        { summaryDate: day, allWeightMetrics: [] },
      ] }, { days: [] }],
      [weight, { dailyWeightSummaries: [{ summaryDate: day }] }, { days: [] }],
      [heartRate, { heartRateValues: [[1_700_000_000_000, null]] }, noHeartRate],
      [heartRate, { heartRateValues: null }, noHeartRate],
      [heartRate, {}, noHeartRate],
    ] as const) {
      upstream.mockResolvedValueOnce(Response.json(upstreamData));
      const result = await send(request);
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual(projected);
    }
  });
  it('prefers the latest weight object and falls back when it is not an object', async () => {
    upstream.mockResolvedValueOnce(Response.json({ dailyWeightSummaries: [
      { summaryDate: startDay, latestWeight: { weight: null }, allWeightMetrics: [{ weight: 80_000 }] },
      { summaryDate: day, latestWeight: 'missing', allWeightMetrics: [{ weight: 500_000 }] },
    ] }));
    const result = await send(weight);
    expect(result.status).toBe(200);
    const empty = { weightKg: null, bodyFatPct: null, muscleMassKg: null, boneMassKg: null, visceralFat: null };
    expect(await result.json()).toEqual({ days: [
      { calendarDate: startDay, ...empty }, { calendarDate: day, ...empty, weightKg: 500 },
    ] });
  });
  it('rejects malformed summary-v3 responses and upstream 204s', async () => {
    const dated = { calendarDate: day };
    const malformed = [
      [summaries, [
        { data: {} }, { data: [null] }, { data: [{ calendarDate: '2024-02-30' }] }, { data: [dated, dated] },
        { data: [{ calendarDate: '2024-02-27' }] }, { data: [{ ...dated, movement: { steps: { value: 0.5 } } }] },
        { data: [{ ...dated, heartRate: { minValue: 19 } }] }, { data: [{ ...dated, stress: { avgLevel: '0' } }] },
        { data: [{ ...dated, stress: { highStressDurationInMillis: 86_400_001 } }] },
      ]],
      [hrv, [
        { hrvSummaries: {} }, { hrvSummaries: [dated, dated] }, { hrvSummaries: [{ calendarDate: '2024-03-01' }] },
        { hrvSummaries: [{ ...dated, lastNightAvg: 0 }] }, { hrvSummaries: [{ ...dated, lastNightAvg: '60' }] },
      ]],
      [weight, [
        { dailyWeightSummaries: {} }, { dailyWeightSummaries: [null] }, { dailyWeightSummaries: [[]] },
        { dailyWeightSummaries: [{}, { summaryDate: day }] },
        { dailyWeightSummaries: [{ summaryDate: day }, { summaryDate: day, latestWeight: { weight: 74_000 } }] },
        ...['2024-02-27', '2024-02-30', '2024-03-01'].map(summaryDate => ({ dailyWeightSummaries: [{ summaryDate }] })),
        ...[{}, 'invalid', [null], [42], [[]]].map(allWeightMetrics => ({ dailyWeightSummaries: [{ summaryDate: day, allWeightMetrics }] })),
        ...[null, startDay].map(calendarDate => ({ dailyWeightSummaries: [{ summaryDate: day, latestWeight: { calendarDate } }] })),
        ...([['weight', 20_000, 500_000], ['bodyFat', 0, 100], ['muscleMass', 0, 200], ['boneMass', 0, 20], ['visceralFat', 0, 60]] as const)
          .flatMap(([field, min, max]) => [String(min), min - 1, max + 1].map(value => ({
            dailyWeightSummaries: [{ summaryDate: day, latestWeight: { [field]: value } }],
          }))),
      ]],
      [sleep, [
        { dailySleepDTO: [] }, { dailySleepDTO: { calendarDate: startDay } }, { dailySleepDTO: { sleepTimeSeconds: -1 } },
        { dailySleepDTO: { averageRespirationValue: 41 } }, { dailySleepDTO: { sleepScores: { overall: { value: 81.5 } } } },
      ]],
      [heartRate, [
        { heartRateValues: {} }, { heartRateValues: [[1_700_000_000_000]] }, { heartRateValues: [['timestamp', 60]] },
        { heartRateValues: [[1_700_000_000_000, '60']] }, { heartRateValues: [[1_700_000_000_000, 251]] },
        { heartRateValues: [], restingHeartRate: 0 },
        ...[startDay, '2024-02-30', 7].map(calendarDate => ({ calendarDate, restingHeartRate: 55, private: 'secret' })),
      ]],
    ] as const;
    for (const [request, bodies] of malformed) {
      for (const response of [...bodies.map(body => Response.json(body)), new Response(null, { status: 204 })]) {
        upstream.mockResolvedValueOnce(response);
        const result = await send(request);
        expect(result.status).toBe(502);
        expect(await result.json()).toEqual({ code: 'contract-failure', error: 'contract-failure' });
      }
    }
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
  ['wrong date', () => Response.json({ data: [{ calendarDate: startDay, movement: { steps: { value: 42 } } }] }), 'contract-failure'],
] as const)('does not retry a summaries-range %s through the actual relay', async (_name, badResponse, code) => {
  vi.useRealTimers(); vi.useFakeTimers({ now: new Date('2026-12-01T00:00:00Z') });
  localStorage.clear(); applyGarminConfigured(true);
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_url, init) => prod(JSON.parse(String(init?.body)))));
  upstream.mockResolvedValueOnce(Response.json({ profileId: 7, displayName: 'A_b-1' }))
    .mockResolvedValueOnce(badResponse()).mockResolvedValueOnce(Response.json({ data: [{ calendarDate: day }] }));
  const context = { signal: new AbortController().signal, retries: 3, token: async () => 'synthetic', check: () => {},
    accountId: 7, commit: vi.fn(async () => {}) };
  const result = expect(fetchGarminDailyRange(context, day, day)).rejects.toMatchObject({ code });
  await vi.advanceTimersByTimeAsync(10_000);
  await result;
  expect(upstream.mock.calls.map(([url]) => url)).toEqual([profile.url, garminDailySummariesUrl(day, day)]);
  expect(context.commit).not.toHaveBeenCalled();
  expect(context.retries).toBe(3);
});

it('rounds stress, sleep and weight through the relay and client and commits the full-day heart-rate mean', async () => {
  vi.useRealTimers(); vi.useFakeTimers({ now: new Date(`${today}T00:00:00Z`) });
  localStorage.clear(); applyGarminConfigured(true);
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_url, init) => prod(JSON.parse(String(init?.body)))));
  upstream.mockResolvedValueOnce(Response.json({ profileId: 7, displayName: 'A_b-1' }))
    .mockResolvedValueOnce(Response.json({ data: [
      { calendarDate: startDay, stress: { highStressDurationInMillis: 29_500 } },
      { calendarDate: day, stress: { highStressDurationInMillis: 30_000 } },
    ] }))
    .mockResolvedValueOnce(Response.json({ hrvSummaries: null }))
    .mockResolvedValueOnce(Response.json({ dailyWeightSummaries: [{ summaryDate: day, latestWeight: { weight: 74_235.5, bodyFat: 18.36 } }] }));
  for (const [calendarDate, seconds] of [[startDay, 29.5], [day, 30]] as const) {
    upstream.mockResolvedValueOnce(Response.json({ dailySleepDTO: { calendarDate, awakeSleepSeconds: seconds } }))
      .mockResolvedValueOnce(Response.json({ calendarDate, restingHeartRate: 55, heartRateValues: [
        [Date.parse(`${calendarDate}T03:00:00Z`), 50], [Date.parse(`${calendarDate}T15:00:00Z`), 90],
      ] }));
  }
  const context = { signal: new AbortController().signal, retries: 0, token: async () => 'synthetic', check: () => {},
    accountId: 7, commit: vi.fn(async () => {}) };
  const result = fetchGarminDailyRange(context, startDay, day);
  const committed = expect(result).resolves.toMatchObject([
    { date: startDay, stress_high_min: 0, sleep_awake_min: 0, hr_day: null, hr_avg: 70, weight: null, body_fat_pct: null },
    { date: day, stress_high_min: 1, sleep_awake_min: 1, hr_day: null, hr_avg: 70, weight: 74.24, body_fat_pct: 18.4 },
  ]);
  await vi.advanceTimersByTimeAsync(10_000);
  await committed;
  expect(context.commit).toHaveBeenCalledExactlyOnceWith(await result, day);
});

it('keeps the pending chunk uncommitted when the relay detects a wrong-day heart-rate response', async () => {
  vi.useRealTimers(); vi.useFakeTimers({ now: new Date(`${today}T00:00:00Z`) });
  localStorage.clear(); applyGarminConfigured(true);
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_url, init) => prod(JSON.parse(String(init?.body)))));
  upstream.mockResolvedValueOnce(Response.json({ profileId: 7, displayName: 'A_b-1' }))
    .mockResolvedValueOnce(Response.json({ data: [{ calendarDate: startDay, movement: { steps: { value: 1000 } } }] }))
    .mockResolvedValueOnce(Response.json({ hrvSummaries: [] }))
    .mockResolvedValueOnce(Response.json({ dailyWeightSummaries: [] }))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ calendarDate: startDay }))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ calendarDate: startDay, restingHeartRate: 55 }));
  const context = { signal: new AbortController().signal, retries: 3, token: async () => 'synthetic', check: () => {},
    accountId: 7, commit: vi.fn(async () => {}) };
  const rejected = expect(fetchGarminDailyRange(context, startDay, day)).rejects.toMatchObject({ code: 'contract-failure', status: 502 });
  await vi.advanceTimersByTimeAsync(10_000);
  await rejected;
  expect(upstream).toHaveBeenCalledTimes(8);
  expect(context.commit).not.toHaveBeenCalled();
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

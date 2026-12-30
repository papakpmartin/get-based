import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { validateGarminDataRequest } from '../lib/proxy-policy.js';
import { applyGarminConfigured, isWearableAdapterAvailable, visibleAdapters, _resetOAuthOverrides } from '../js/wearable-adapters.js';
import { fetchGarminDailyRange, fetchGarminPersonalInfo, garminDays, parseGarminDaily, type GarminRange } from '../js/wearables-garmin.js';

vi.mock('../shared/garmin-contract.js', async original => ({
  ...await original<typeof import('../shared/garmin-contract.js')>(), GARMIN_CONTRACT_VERSION: 'summary-v1',
}));
const day = '2024-02-29';
const identity = { profileId: 7, displayName: 'User-1' };
const remote = vi.fn<typeof fetch>();
const context = (): GarminRange => ({ signal: new AbortController().signal, retries: 3, check: () => {},
  token: async () => 'synthetic', accountId: 7, commit: vi.fn(async () => {}) });
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-01-01'), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  localStorage.clear();
  applyGarminConfigured(true);
  vi.stubGlobal('fetch', remote.mockReset());
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); _resetOAuthOverrides(); });

it('requires strict self-host capability, durable pacing storage and locks even on developer hosts', async () => {
  expect(visibleAdapters([], { hostname: 'localhost' }).map(a => a.id)).toContain('garmin');
  expect(isWearableAdapterAvailable('garmin', { hostname: 'app.getbased.health' })).toBe(false);
  _resetOAuthOverrides();
  expect(isWearableAdapterAvailable('garmin')).toBe(false);
  for (const value of [1, 'true', {}, false, undefined]) {
    applyGarminConfigured(value);
    expect(isWearableAdapterAvailable('garmin')).toBe(false);
  }
  applyGarminConfigured(true);
  for (const name of ['navigator', 'localStorage']) {
    const old = globalThis[name as 'navigator' | 'localStorage'];
    vi.stubGlobal(name, {});
    await expect(fetchGarminPersonalInfo(context())).rejects.toMatchObject({ code: 'deployment-unavailable' });
    vi.stubGlobal(name, old);
  }
  expect(remote).not.toHaveBeenCalled();
});

it('accepts measured zero and the upper bound, never mapping unapproved metrics', () => {
  for (const totalSteps of [0, 200000]) {
    const { steps, source, date, ...other } = parseGarminDaily(day, { calendarDate: day, totalSteps,
      bodyBatteryDelta: 33, temperatureDeviation: 1, hrvSummary: { lastNightAvg: 42, weeklyAvg: 44 },
      dailySleepDTO: { sleepTimeSeconds: 100, timeInBedSeconds: 500, deepSleepSeconds: 10, awakeSleepSeconds: 0,
        sleepScores: { overall: { value: 80 } } }, readiness: [{ score: 2 }], activities: [{ steps: 7, averageHR: 100 }] });
    expect({ source, date, steps }).toEqual({ source: 'garmin', date: day, steps: totalSteps });
    expect(Object.values(other).every(value => value === null)).toBe(true);
  }
  for (const value of [null, {}, [], [{ calendarDate: day, totalSteps: 3 }], { readiness: 4 }, { weeklyAvg: 4 },
    { activities: [{ date: '2024-01-01', steps: 10 }] }, { calendarDate: '2024-02-28', totalSteps: 7 },
    { calendarDate: day, totalSteps: 7, error: true }, ...[null, undefined, true, '1', -1, NaN, Infinity, 1.1, 200001, 2 ** 53]
      .map(totalSteps => ({ calendarDate: day, totalSteps }))]) expect(() => parseGarminDaily(day, value)).toThrow('invalid-response');
});

it('checks UTC round trips, leap days, DST, future, order and inclusive bounds before any read', async () => {
  expect(garminDays('2024-02-28', '2024-03-11')).toBe(13);
  for (const [start, end] of [['2023-02-29', day], [day, '2024-02-28'], ['2024-01-01', '2024-03-31'],
    ['2026-01-01', '2026-01-02'], ['2026-1-1', '2026-01-01']] as const) {
    await expect(fetchGarminDailyRange(context(), start, end)).rejects.toMatchObject({ code: 'invalid-input' });
  }
  expect(remote).not.toHaveBeenCalled();
});

it('uses only 91 policy-valid paced reads for 90 days and keeps confirmed empty days out of rows', async () => {
  const starts: number[] = [];
  remote.mockImplementation(async (url, init) => {
    starts.push(Date.now());
    expect(url).toBe('/api/proxy');
    expect(init).toMatchObject({ method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store' });
    const body: Record<string, unknown> = JSON.parse(String(init?.body));
    expect(body.headers).toEqual({ Accept: 'application/json', Authorization: 'Bearer synthetic' });
    const result = validateGarminDataRequest(body);
    if (!result.ok) throw new Error('Policy rejected');
    if (!result.day) return Response.json(identity);
    return result.day === day ? new Response(null, { status: 204 }) : Response.json({ calendarDate: result.day, totalSteps: 0 });
  });
  const ctx = context();
  const pending = fetchGarminDailyRange(ctx, '2024-01-01', '2024-03-30');
  await vi.advanceTimersByTimeAsync(91000);
  const rows = await pending;
  expect(rows).toHaveLength(89);
  expect(rows.map(r => r.date)).not.toContain(day);
  expect(rows.at(-1)?.date).toBe('2024-03-30');
  expect(ctx.commit).toHaveBeenCalledTimes(13);
  expect(starts).toHaveLength(91);
  expect(starts.every((t, i) => !i || t - starts[i - 1]! >= 1000)).toBe(true);
});

it('rejects empty or mismatched identity, and malformed daily successes without retries', async () => {
  for (const bad of [new Response(null, { status: 204 }), Response.json({}), Response.json({ ...identity, displayName: '..' }),
    Response.json({ ...identity, profileId: 8 }), Response.json({ ...identity, profileId: '7' })]) {
    localStorage.clear(); remote.mockResolvedValueOnce(bad);
    await expect(fetchGarminDailyRange(context(), day, day)).rejects.toThrow(/invalid-response|account-mismatch/);
  }
  for (const bad of [new Response('<html>'), new Response(''), Response.json(null), Response.json([]), Response.json({})]) {
    localStorage.clear(); remote.mockResolvedValueOnce(Response.json(identity)).mockResolvedValueOnce(bad);
    const rejection = expect(fetchGarminDailyRange(context(), day, day)).rejects.toThrow('invalid-response');
    await vi.advanceTimersByTimeAsync(1500);
    await rejection;
  }
  expect(remote).toHaveBeenCalledTimes(15);
});

it('stops queued callers on a shared relay cooldown, then supports cancellation during pacing', async () => {
  remote.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '30' } }));
  const until = Date.now() + 30000;
  const results = await Promise.allSettled([fetchGarminPersonalInfo(context()), fetchGarminPersonalInfo(context())]);
  for (const result of results) expect(result).toMatchObject({ status: 'rejected', reason: { code: 'rate-limited', retryAt: until } });
  expect(remote).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(30000);
  remote.mockResolvedValueOnce(Response.json(identity));
  await fetchGarminPersonalInfo(context());
  const controller = new AbortController();
  const aborted = expect(fetchGarminPersonalInfo({ ...context(), signal: controller.signal })).rejects.toThrow('cancelled');
  await vi.advanceTimersByTimeAsync(100);
  controller.abort(); await aborted;
  expect(remote).toHaveBeenCalledTimes(2);
});

it('serializes a slow response across callers without blocking unrelated proxy traffic', async () => {
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const requests: string[] = [];
  remote.mockImplementation(async (_url, init) => {
    if (init?.body === 'other') { requests.push('other'); return Response.json({}); }
    requests.push('garmin');
    await slow;
    return Response.json(identity);
  });
  const first = fetchGarminPersonalInfo(context()), second = fetchGarminPersonalInfo(context());
  await vi.advanceTimersByTimeAsync(3000);
  await fetch('/api/proxy', { method: 'POST', body: 'other' });
  expect(requests).toEqual(['garmin', 'other']);
  release();
  await Promise.all([first, second]);
  expect(requests).toEqual(['garmin', 'other', 'garmin']);
});

it('bounds transient retries to one per read and three per run', async () => {
  const ctx = context();
  for (let i = 0; i < 4; i++) {
    remote.mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(Response.json(identity));
    const read = fetchGarminPersonalInfo(ctx);
    const assertion = i < 3 ? expect(read).resolves.toEqual(identity) : expect(read).rejects.toThrow('upstream-failure');
    await vi.advanceTimersByTimeAsync(3000); await assertion;
  }
  expect(remote).toHaveBeenCalledTimes(7);
});

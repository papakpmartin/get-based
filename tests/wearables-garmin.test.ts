import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { validateGarminDataRequest } from '../lib/proxy-policy.js';
import { applyGarminConfigured, isWearableAdapterAvailable, visibleAdapters, _resetOAuthOverrides } from '../js/wearable-adapters.js';
import { garminDailySummariesUrl, garminHeartRateDayUrl, garminHrvRangeUrl, garminProfileUrl, garminSleepDayUrl,
  garminWeightRangeUrl } from '../shared/garmin-contract.js';
import { fetchGarminDailyRange, fetchGarminPersonalInfo, garminDays, parseGarminHeartRateDay, parseGarminHrvRange,
  parseGarminSleepDay, parseGarminSummaries, parseGarminWeightRange, shiftGarminDay, type GarminRange } from '../js/wearables-garmin.js';

vi.mock('../shared/garmin-contract.js', async original => ({
  ...await original<typeof import('../shared/garmin-contract.js')>(), GARMIN_CONTRACT_VERSION: 'summary-v3',
}));
const day = '2024-02-29';
const emptyWeight = { weightKg: null, bodyFatPct: null, muscleMassKg: null, boneMassKg: null, visceralFat: null };
const weightDay = { calendarDate: day, weightKg: 74.23, bodyFatPct: 18.4, muscleMassKg: 53.6, boneMassKg: 3.1, visceralFat: 7.2 };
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

it('accepts null and absent metrics, measured zeros and boundary values without mapping extra fields', () => {
  for (const steps of [0, 200_000]) {
    expect(parseGarminSummaries({ days: [{ calendarDate: day, steps, highStressSeconds: 0, avgStressLevel: 0,
      restingHeartRate: null, bodyBatteryDelta: 33, temperatureDeviation: 1, hrvSummary: { lastNightAvg: 42 },
      dailySleepDTO: { sleepTimeSeconds: 100 }, readiness: [{ score: 2 }], activities: [{ steps: 7, averageHR: 100 }],
    }] }, day, day)).toEqual(new Map([[day, { steps, stress_avg: 0, stress_high_min: 0 }]]));
  }
  expect(parseGarminHrvRange({ days: [{ calendarDate: day, lastNightAvg: null }, { calendarDate: '2024-03-01' }] }, day, '2024-03-01'))
    .toEqual(new Map([[day, {}], ['2024-03-01', {}]]));
  expect(parseGarminSleepDay(day, { day: null })).toEqual({});
  expect(parseGarminSleepDay(day, { day: { calendarDate: day, totalSeconds: null, awakeSeconds: 0 } })).toEqual({ sleep_awake_min: 0 });
  expect(parseGarminHeartRateDay(day, { day: { calendarDate: day, averageHeartRate: null } })).toEqual({});
});

it('rejects malformed ranges, invalid dates and nonnumeric or out-of-range metrics', () => {
  const dated = { calendarDate: day };
  for (const parse of [parseGarminSummaries, parseGarminHrvRange, parseGarminWeightRange]) {
    for (const payload of [null, {}, [], [dated], { days: null }, { days: {} }, { days: [null] }, { days: [{}] },
      { days: [{ ...emptyWeight, ...dated }, { ...emptyWeight, ...dated }] }, { days: [], error: true }, { days: [{ ...dated, errors: [] }] },
      ...['2024-02-30', '2024-02-28', '2024-03-01'].map(calendarDate => ({ days: [{ calendarDate }] }))]) {
      expect(() => parse(payload, day, day)).toThrow('invalid-response');
    }
  }
  for (const invalid of [...[true, '1', -1, NaN, Infinity, 1.1, 200_001, 2 ** 53].map(steps => ({ steps })),
    { restingHeartRate: 19 }, { minHeartRate: '40' }, { maxHeartRate: 251 }, { avgStressLevel: 101 }, { highStressSeconds: 86_401 }]) {
    expect(() => parseGarminSummaries({ days: [{ ...dated, ...invalid }] }, day, day)).toThrow('invalid-response');
  }
  for (const lastNightAvg of ['60', 0, 301, NaN]) {
    expect(() => parseGarminHrvRange({ days: [{ ...dated, lastNightAvg }] }, day, day)).toThrow('invalid-response');
  }
});

it('maps weight and body composition, preserving fractions and zeros while ignoring unknown fields', () => {
  const start = '2024-02-28', end = '2024-03-01';
  expect(parseGarminWeightRange({ days: [] }, start, end)).toEqual(new Map());
  expect(parseGarminWeightRange({ days: [
    { calendarDate: start, ...emptyWeight },
    { ...weightDay, bodyWater: 60, bmi: 24, metabolicAge: 36, fat_mass_kg: 14 },
    { calendarDate: end, weightKg: 20, bodyFatPct: 0, muscleMassKg: 0, boneMassKg: 0, visceralFat: 0 },
  ] }, start, end)).toEqual(new Map([
    [start, {}],
    [day, { weight: 74.23, body_fat_pct: 18.4, muscle_mass_kg: 53.6, bone_mass_kg: 3.1, visceral_fat: 7.2 }],
    [end, { weight: 20, body_fat_pct: 0, muscle_mass_kg: 0, bone_mass_kg: 0, visceral_fat: 0 }],
  ]));
  expect(parseGarminWeightRange({ days: [{ calendarDate: day, weightKg: 500, bodyFatPct: 100,
    muscleMassKg: 200, boneMassKg: 20, visceralFat: 60 }] }, day, day).get(day)).toEqual({
    weight: 500, body_fat_pct: 100, muscle_mass_kg: 200, bone_mass_kg: 20, visceral_fat: 60,
  });
});

it('rejects missing and malformed weight fields and invalid requested day bounds', () => {
  for (const [field, min, max] of [
    ['weightKg', 20, 500], ['bodyFatPct', 0, 100], ['muscleMassKg', 0, 200], ['boneMassKg', 0, 20], ['visceralFat', 0, 60],
  ] as const) {
    const missing: Partial<typeof weightDay> = { ...weightDay };
    delete missing[field];
    expect(() => parseGarminWeightRange({ days: [missing] }, day, day)).toThrow('invalid-response');
    for (const value of ['20', true, NaN, Infinity, min - 0.01, max + 0.01]) {
      expect(() => parseGarminWeightRange({ days: [{ ...weightDay, [field]: value }] }, day, day)).toThrow('invalid-response');
    }
  }
  for (const [start, end] of [['2024-02-30', day], [day, '2024-02-30'], [day, '2024-02-28']] as const) {
    expect(() => parseGarminWeightRange({ days: [] }, start, end)).toThrow('invalid-response');
  }
});

it('rejects malformed day envelopes, wrong dates and invalid sleep or heart-rate metrics', () => {
  const dated = { calendarDate: day };
  for (const parse of [parseGarminSleepDay, parseGarminHeartRateDay]) {
    for (const payload of [null, [], {}, { day: [] }, { day: {} }, { day: { calendarDate: '2024-02-28' } }, { day: dated, error: true }]) {
      expect(() => parse(day, payload)).toThrow('invalid-response');
    }
  }
  for (const invalid of [{ totalSeconds: -1 }, { deepSeconds: '60' }, { lightSeconds: 86_401 }, { remSeconds: NaN },
    { awakeSeconds: Infinity }, { avgHeartRate: 251 }, { breathingRate: 3 }, { score: 101 }, { score: 81.5 }]) {
    expect(() => parseGarminSleepDay(day, { day: { ...dated, ...invalid } })).toThrow('invalid-response');
  }
  expect(() => parseGarminHeartRateDay(day, { day: null })).toThrow('invalid-response');
  for (const invalid of [{ restingHeartRate: 0 }, { averageHeartRate: '60' }, { minHeartRate: 19 }, { maxHeartRate: 251 }]) {
    expect(() => parseGarminHeartRateDay(day, { day: { ...dated, ...invalid } })).toThrow('invalid-response');
  }
});

it('checks UTC round trips, leap days, DST, future, order and inclusive bounds before any read', async () => {
  expect(garminDays('2024-02-28', '2024-03-11')).toBe(13);
  for (const [start, end] of [['2023-02-29', day], [day, '2024-02-28'], ['2024-01-01', '2024-03-31'],
    ['2026-01-01', '2026-01-02'], ['2026-1-1', '2026-01-01']] as const) {
    await expect(fetchGarminDailyRange(context(), start, end)).rejects.toMatchObject({ code: 'invalid-input' });
  }
  expect(remote).not.toHaveBeenCalled();
});

it('uses three ranged reads and paced daily reads for a 90-day backfill, merging metrics and committing weekly', async () => {
  const start = '2024-01-01', end = '2024-03-30';
  const dates = Array.from({ length: 90 }, (_, i) => shiftGarminDay(start, i));
  const requests: string[] = [];
  const starts: number[] = [];
  remote.mockImplementation(async (url, init) => {
    starts.push(Date.now());
    expect(url).toBe('/api/proxy');
    expect(init).toMatchObject({ method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store' });
    const body: Record<string, unknown> = JSON.parse(String(init?.body));
    expect(body.headers).toEqual({ Accept: 'application/json', Authorization: 'Bearer synthetic' });
    const result = validateGarminDataRequest(body);
    if (!result.ok) throw new Error('Policy rejected');
    requests.push(result.url);
    switch (result.kind) {
      case 'profile': return Response.json(identity);
      case 'summaries-range': return Response.json({ days: [
        { calendarDate: day, steps: 0, restingHeartRate: 56, minHeartRate: 42, maxHeartRate: 163, avgStressLevel: 32.5, highStressSeconds: 510 },
        { calendarDate: start, restingHeartRate: 59, steps: null },
      ] });
      case 'hrv-range': return Response.json({ days: [{ calendarDate: day, lastNightAvg: 46.2 }, { calendarDate: start, lastNightAvg: null }] });
      case 'weight-range': return Response.json({ days: [weightDay, { calendarDate: start, ...emptyWeight }] });
      case 'sleep-day': return Response.json({ day: result.day === day ? { calendarDate: day, totalSeconds: 25_230,
        deepSeconds: 3600, lightSeconds: 15_540, remSeconds: 6090, awakeSeconds: 0, avgHeartRate: 51.5, breathingRate: 13.6, score: 91 } : null });
      case 'heart-rate-day': return Response.json({ day: result.day === day ? { calendarDate: day, restingHeartRate: 52,
        averageHeartRate: 65.2, minHeartRate: 43, maxHeartRate: 160 } : { calendarDate: result.day, restingHeartRate: null } });
      default: throw new Error('Unexpected Garmin endpoint');
    }
  });
  const ctx = context();
  const pending = fetchGarminDailyRange(ctx, start, end);
  await vi.advanceTimersByTimeAsync(184_000);
  const rows = await pending;
  expect(rows).toHaveLength(90);
  expect(rows.find(r => r.date === day)).toMatchObject({ source: 'garmin', date: day, steps: 0, rhr: 52, hr_min: 42, hr_max: 163,
    hr_avg: 65.2, hr_day: null, stress_avg: 32.5, stress_high_min: 9, hrv_rmssd: 46.2, sleep_total_min: 421, sleep_deep_min: 60,
    sleep_light_min: 259, sleep_rem_min: 102, sleep_awake_min: 0, sleep_hr_avg: 51.5, sleep_breathing_rate: 13.6, sleep_score: 91,
    weight: 74.23, body_fat_pct: 18.4, muscle_mass_kg: 53.6, bone_mass_kg: 3.1, visceral_fat: 7.2 });
  expect(rows[0]).toMatchObject({ date: start, rhr: 59, steps: null, hrv_rmssd: null, sleep_score: null, hr_avg: null });
  const { source, date, ...metrics } = rows.at(-1)!;
  expect({ source, date }).toEqual({ source: 'garmin', date: end });
  expect(Object.values(metrics).every(value => value === null)).toBe(true);
  expect(ctx.commit).toHaveBeenCalledTimes(13);
  for (let offset = 0; offset < rows.length; offset += 7) {
    const chunk = rows.slice(offset, offset + 7);
    expect(ctx.commit).toHaveBeenNthCalledWith(offset / 7 + 1, chunk, chunk.at(-1)!.date);
  }
  expect(requests).toEqual([garminProfileUrl(), garminDailySummariesUrl(start, end), garminHrvRangeUrl(start, end), garminWeightRangeUrl(start, end),
    ...dates.flatMap(date => [garminSleepDayUrl(identity.displayName, date), garminHeartRateDayUrl(identity.displayName, date)])]);
  expect(starts).toHaveLength(184);
  expect(starts.every((t, i) => !i || t - starts[i - 1]! >= 1000)).toBe(true);
});

it('rejects invalid or mismatched identity before making data requests', async () => {
  for (const bad of [new Response(null, { status: 204 }), Response.json({}), Response.json({ ...identity, displayName: '..' }),
    Response.json({ ...identity, profileId: '7' })]) {
    localStorage.clear(); remote.mockResolvedValueOnce(bad);
    await expect(fetchGarminDailyRange(context(), day, day)).rejects.toMatchObject({ code: 'invalid-response' });
  }
  localStorage.clear(); remote.mockResolvedValueOnce(Response.json({ ...identity, profileId: 8 }));
  await expect(fetchGarminDailyRange(context(), day, day)).rejects.toMatchObject({ code: 'account-mismatch' });
  expect(remote.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).url)).toEqual(Array(5).fill(garminProfileUrl()));
});

it('rejects malformed data successes without retries or commits', async () => {
  for (const bad of [new Response('<html>'), new Response(''), new Response(null, { status: 204 }), Response.json(null), Response.json([]), Response.json({})]) {
    localStorage.clear(); remote.mockResolvedValueOnce(Response.json(identity)).mockResolvedValueOnce(bad);
    const ctx = context();
    const rejection = expect(fetchGarminDailyRange(ctx, day, day)).rejects.toMatchObject({ code: 'invalid-response' });
    await vi.advanceTimersByTimeAsync(1500);
    await rejection;
    expect(ctx.commit).not.toHaveBeenCalled();
    expect(ctx.retries).toBe(3);
  }
  expect(remote).toHaveBeenCalledTimes(12);
});

it('retries only the rejected range request with the replacement token', async () => {
  remote.mockResolvedValueOnce(Response.json(identity))
    .mockResolvedValueOnce(Response.json({ days: [] }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ days: [{ calendarDate: day, lastNightAvg: 65 }] }))
    .mockResolvedValueOnce(Response.json({ days: [] }))
    .mockResolvedValueOnce(Response.json({ day: null }))
    .mockResolvedValueOnce(Response.json({ day: { calendarDate: day } }));
  let currentToken = 'first';
  const token = vi.fn(async (rejected?: string) => {
    if (rejected === 'first') currentToken = 'second';
    return currentToken;
  });
  const ctx = { ...context(), token };
  const pending = fetchGarminDailyRange(ctx, day, day);
  await vi.advanceTimersByTimeAsync(6000);
  expect(await pending).toMatchObject([{ hrv_rmssd: 65 }]);
  expect(token).toHaveBeenNthCalledWith(4, 'first');
  expect(remote.mock.calls.map(([, init]) => {
    const { url, headers } = JSON.parse(String(init?.body));
    return [url, headers.Authorization];
  })).toEqual([
    [garminProfileUrl(), 'Bearer first'],
    [garminDailySummariesUrl(day, day), 'Bearer first'],
    [garminHrvRangeUrl(day, day), 'Bearer first'],
    [garminHrvRangeUrl(day, day), 'Bearer second'],
    [garminWeightRangeUrl(day, day), 'Bearer second'],
    [garminSleepDayUrl(identity.displayName, day), 'Bearer second'],
    [garminHeartRateDayUrl(identity.displayName, day), 'Bearer second'],
  ]);
  expect(ctx.retries).toBe(3);
  expect(ctx.commit).toHaveBeenCalledOnce();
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

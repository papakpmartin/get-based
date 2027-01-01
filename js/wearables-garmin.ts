import { GARMIN_CONTRACT_VERSION, garminDailySummariesUrl, garminHeartRateDayUrl, garminHrvRangeUrl, garminProfileUrl, garminSleepDayUrl,
  garminWeightRangeUrl, hasGarminSummary, isGarminDay, isGarminDisplayName, isGarminProfileId, isGarminToken,
  type GarminErrorCode } from '../shared/garmin-contract.js';
import { isWearableAdapterAvailable, type CanonicalWearableMetricId } from './wearable-adapters.js';
import { createBasicWearableRow } from './wearable-daily-row.js';
import { getProxyApiUrl } from './proxy-runtime.js';

type Failure = GarminErrorCode | 'invalid-response' | 'cancelled' | 'needs-reauth' | 'account-mismatch'
  | 'storage-failure' | 'disconnected' | 'network';
export class GarminError extends Error {
  readonly code: Failure;
  readonly status: number;
  readonly retryAt: number;
  resumeDate?: string;
  constructor(code: Failure, status = 0, retryAt = 0) {
    super(code);
    this.code = code;
    this.status = status;
    this.retryAt = retryAt;
  }
}

function check(signal: AbortSignal) {
  if (signal.aborted) throw new GarminError('cancelled');
  if (!isWearableAdapterAvailable('garmin') || getProxyApiUrl() !== '/api/proxy') throw new GarminError('deployment-unavailable');
}

function wait(ms: number, signal: AbortSignal) {
  check(signal);
  if (ms <= 0) return;
  return new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new GarminError('cancelled')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
const codes: readonly GarminErrorCode[] = ['invalid-input', 'invalid-credentials', 'invalid-code', 'expired',
  'unsupported-challenge', 'in-progress', 'deployment-unavailable', 'SELF_HOST_ONLY_PROVIDER', 'forbidden', 'unauthorized',
  'contract-failure', 'permanent-failure'];
const nextKey = 'garmin-next:v1', cooldownKey = 'garmin-cooldown:v1';
export type GarminSubmission = { garmin_credentials: { email: string; password: string } }
  | { garmin_mfa: { challenge: string; code: string } };
type GarminRequest = GarminSubmission | { garmin_cancel: { challenge: string } }
  | { url: string; method: 'GET'; headers: { Accept: 'application/json'; Authorization: string } };
function timestamp(key: string) {
  const value = Number(localStorage.getItem(key));
  if (!Number.isSafeInteger(value) || value < 0) throw new GarminError('storage-failure');
  return value;
}

// Keep the origin lock through response consumption. Storage events publish cooldowns to other tabs;
// every queued caller reads the durable deadline again inside the lock.
export async function garminPost(payload: () => Promise<GarminRequest>, signal: AbortSignal) {
  check(signal);
  try {
    return await navigator.locks.request('getbased:garmin:relay', { signal }, async () => {
      const cooldown = timestamp(cooldownKey);
      if (cooldown > Date.now()) throw new GarminError('rate-limited', 429, cooldown);
      const next = timestamp(nextKey);
      while (next > Date.now()) await wait(Math.min(next - Date.now(), 60_000), signal);
      check(signal);
      const body = JSON.stringify(await payload());
      check(signal);
      localStorage.setItem(nextKey, String(Date.now() + 1000));
      const active = AbortSignal.any([signal, AbortSignal.timeout(50_000)]);
      const response = await fetch('/api/proxy', { method: 'POST', mode: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { 'Content-Type': 'application/json' }, body, signal: active }).catch(() => { throw new GarminError('network'); });
      const { status } = response;
      let retryAt = 0;
      if (status === 429 || status === 503) {
        const retry = response.headers.get('retry-after') ?? '';
        const date = new Date(retry);
        const seconds = /^\d+$/.test(retry) && Date.now() + Number(retry) * 1000 <= 8.64e15
          ? Number(retry) : date.toUTCString() === retry && date.getTime() > Date.now()
            ? Math.ceil((date.getTime() - Date.now()) / 1000) : status === 429 ? 60 : 0;
        if (seconds) {
          retryAt = Date.now() + seconds * 1000;
          localStorage.setItem(cooldownKey, String(retryAt));
        }
      }
      const json = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/json';
      const data: unknown = json ? await response.json().catch(() => null) : null;
      if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
      check(signal);
      if (!response.ok) {
        const code = object(data) && codes.find(c => c === data.code);
        throw new GarminError(status === 429 ? 'rate-limited' : code || 'upstream-failure', status, retryAt);
      }
      if (active.aborted) throw new GarminError('network');
      if (status === 204) return { status, data: null };
      if (!object(data) || 'error' in data || 'errors' in data) throw new GarminError('invalid-response');
      return { status, data };
    });
  } catch (error) {
    check(signal);
    throw error instanceof GarminError ? error : new GarminError('storage-failure');
  }
}

export interface GarminRead {
  signal: AbortSignal;
  retries: number;
  token: (rejected?: string, terminal?: boolean) => Promise<string>;
  check: () => void;
}

async function read(url: string, context: GarminRead) {
  let transient = false, rejected: string | undefined;
  for (;;) {
    context.check();
    let token = '';
    try {
      const { status, data } = await garminPost(async () => {
        token = await context.token(rejected);
        context.check();
        if (!isGarminToken(token)) throw new GarminError('needs-reauth');
        return { url, method: 'GET', headers: { Accept: 'application/json', Authorization: `Bearer ${token}` } };
      }, context.signal);
      context.check();
      if (status !== 200 && status !== 204) throw new GarminError('invalid-response');
      return data;
    } catch (error) {
      context.check();
      if (!(error instanceof GarminError)) throw error;
      if (error.status === 401 && token) {
        if (rejected) { await context.token(token, true); throw new GarminError('needs-reauth'); }
        rejected = token;
      } else if (!transient && context.retries > 0 && !error.retryAt && (error.code === 'network'
          || error.code === 'upstream-failure' && [500, 502, 503, 504].includes(error.status))) {
        transient = true;
        context.retries--;
        await wait(500 + Math.random() * 1000, context.signal);
      } else throw error;
    }
  }
}

export async function fetchGarminPersonalInfo(context: GarminRead) {
  const data = await read(garminProfileUrl(), context);
  if (!isGarminProfileId(data?.profileId) || !isGarminDisplayName(data.displayName)) throw new GarminError('invalid-response');
  return { profileId: data.profileId, displayName: data.displayName };
}

type PartialMetrics = Partial<Record<CanonicalWearableMetricId, number>>;

function responseRecord(value: unknown): Record<string, unknown> {
  if (!object(value) || 'error' in value || 'errors' in value) throw new GarminError('invalid-response');
  return value;
}

function metric(value: unknown, min: number, max: number, integer = false): number | null {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max
      || (integer && !Number.isInteger(value))) throw new GarminError('invalid-response');
  return value;
}

function addMetric(metrics: PartialMetrics, id: CanonicalWearableMetricId, value: number | null) {
  if (value !== null) metrics[id] = value;
}

function durationMinutes(value: unknown): number | null {
  const seconds = metric(value, 0, 86_400);
  return seconds === null ? null : Math.round(seconds / 60);
}

function parseRange(payload: unknown, start: string, end: string,
  parseDay: (record: Record<string, unknown>) => PartialMetrics) {
  const { days } = responseRecord(payload);
  if (!Array.isArray(days) || !isGarminDay(start) || !isGarminDay(end) || start > end) {
    throw new GarminError('invalid-response');
  }
  const result = new Map<string, PartialMetrics>();
  for (const item of days as unknown[]) {
    const record = responseRecord(item);
    const { calendarDate } = record;
    if (!isGarminDay(calendarDate) || calendarDate < start || calendarDate > end || result.has(calendarDate)) {
      throw new GarminError('invalid-response');
    }
    result.set(calendarDate, parseDay(record));
  }
  return result;
}

export function parseGarminSummaries(payload: unknown, start: string, end: string) {
  return parseRange(payload, start, end, record => {
    const metrics: PartialMetrics = {};
    addMetric(metrics, 'steps', metric(record.steps, 0, 200_000, true));
    addMetric(metrics, 'rhr', metric(record.restingHeartRate, 20, 250));
    addMetric(metrics, 'hr_min', metric(record.minHeartRate, 20, 250));
    addMetric(metrics, 'hr_max', metric(record.maxHeartRate, 20, 250));
    addMetric(metrics, 'stress_avg', metric(record.avgStressLevel, 0, 100));
    addMetric(metrics, 'stress_high_min', durationMinutes(record.highStressSeconds));
    return metrics;
  });
}

export function parseGarminHrvRange(payload: unknown, start: string, end: string) {
  return parseRange(payload, start, end, record => {
    const metrics: PartialMetrics = {};
    addMetric(metrics, 'hrv_rmssd', metric(record.lastNightAvg, 1, 300));
    return metrics;
  });
}

export function parseGarminWeightRange(payload: unknown, start: string, end: string) {
  return parseRange(payload, start, end, record => {
    const metrics: PartialMetrics = {};
    const fields = [
      ['weightKg', 'weight', 20, 500],
      ['bodyFatPct', 'body_fat_pct', 0, 100],
      ['muscleMassKg', 'muscle_mass_kg', 0, 200],
      ['boneMassKg', 'bone_mass_kg', 0, 20],
      ['visceralFat', 'visceral_fat', 0, 60],
    ] as const;
    for (const [field, id, min, max] of fields) {
      const value = record[field];
      if (value === undefined) throw new GarminError('invalid-response');
      addMetric(metrics, id, metric(value, min, max));
    }
    return metrics;
  });
}

function datedRecord(day: string, value: unknown) {
  const record = responseRecord(value);
  if (!isGarminDay(day) || record.calendarDate !== day) throw new GarminError('invalid-response');
  return record;
}

export function parseGarminSleepDay(day: string, payload: unknown): PartialMetrics {
  const { day: value } = responseRecord(payload);
  if (value === null && isGarminDay(day)) return {};
  const record = datedRecord(day, value);
  const metrics: PartialMetrics = {};
  addMetric(metrics, 'sleep_total_min', durationMinutes(record.totalSeconds));
  addMetric(metrics, 'sleep_deep_min', durationMinutes(record.deepSeconds));
  addMetric(metrics, 'sleep_light_min', durationMinutes(record.lightSeconds));
  addMetric(metrics, 'sleep_rem_min', durationMinutes(record.remSeconds));
  addMetric(metrics, 'sleep_awake_min', durationMinutes(record.awakeSeconds));
  addMetric(metrics, 'sleep_hr_avg', metric(record.avgHeartRate, 20, 250));
  addMetric(metrics, 'sleep_breathing_rate', metric(record.breathingRate, 4, 40));
  addMetric(metrics, 'sleep_score', metric(record.score, 0, 100, true));
  return metrics;
}

export function parseGarminHeartRateDay(day: string, payload: unknown): PartialMetrics {
  const record = datedRecord(day, responseRecord(payload).day);
  // Min/max are validated here but sourced from the summaries endpoint.
  metric(record.minHeartRate, 20, 250);
  metric(record.maxHeartRate, 20, 250);
  const metrics: PartialMetrics = {};
  addMetric(metrics, 'rhr', metric(record.restingHeartRate, 20, 250));
  addMetric(metrics, 'hr_avg', metric(record.averageHeartRate, 20, 250));
  return metrics;
}

export const garminToday = () => new Date().toISOString().slice(0, 10);
export const shiftGarminDay = (day: string, n: number) => new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
export function garminDays(start: string, end: string) {
  if (!isGarminDay(start) || !isGarminDay(end) || start > end || end > garminToday()
      || Date.parse(end) - Date.parse(start) >= 90 * 86400000) throw new GarminError('invalid-input');
  return (Date.parse(end) - Date.parse(start)) / 86400000 + 1;
}
const sleepDefaults = {
  sleep_total_min: null, sleep_deep_min: null, sleep_light_min: null, sleep_rem_min: null, sleep_awake_min: null,
  sleep_hr_avg: null, sleep_breathing_rate: null,
};
const bodyDefaults = {
  weight: null, body_fat_pct: null, muscle_mass_kg: null, bone_mass_kg: null, visceral_fat: null,
};
type GarminDailyRow = ReturnType<typeof createBasicWearableRow<'garmin'>>
  & Record<keyof typeof sleepDefaults | keyof typeof bodyDefaults, number | null>;

export interface GarminRange extends GarminRead {
  accountId: number;
  commit: (rows: GarminDailyRow[], last: string) => Promise<void>;
}
export async function fetchGarminDailyRange(context: GarminRange, start: string, end: string) {
  if (!hasGarminSummary(GARMIN_CONTRACT_VERSION)) throw new GarminError('deployment-unavailable');
  const count = garminDays(start, end);
  const { profileId, displayName } = await fetchGarminPersonalInfo(context);
  if (profileId !== context.accountId) throw new GarminError('account-mismatch');
  // garminDays caps sync windows at 90 days, within the ranged endpoints' 365-day limit.
  const summaries = parseGarminSummaries(await read(garminDailySummariesUrl(start, end), context), start, end);
  const hrv = parseGarminHrvRange(await read(garminHrvRangeUrl(start, end), context), start, end);
  const weight = parseGarminWeightRange(await read(garminWeightRangeUrl(start, end), context), start, end);
  const rows: GarminDailyRow[] = [];
  let chunk: GarminDailyRow[] = [];
  for (let i = 0; i < count; i++) {
    const day = shiftGarminDay(start, i);
    const sleep = parseGarminSleepDay(day, await read(garminSleepDayUrl(displayName, day), context));
    const heartRate = parseGarminHeartRateDay(day, await read(garminHeartRateDayUrl(displayName, day), context));
    chunk.push({ ...createBasicWearableRow('garmin', day), ...sleepDefaults, ...bodyDefaults,
      ...summaries.get(day), ...hrv.get(day), ...weight.get(day), ...sleep, ...heartRate });
    if ((i + 1) % 7 === 0 || day === end) {
      context.check();
      await context.commit(chunk, day);
      context.check();
      rows.push(...chunk);
      chunk = [];
    }
  }
  return rows;
}

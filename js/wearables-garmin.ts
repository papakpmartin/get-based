import { garminProfileUrl, garminSummaryUrl, isGarminDay, isGarminDisplayName, isGarminProfileId, isGarminToken,
  type GarminErrorCode } from '../shared/garmin-contract.js';
import { isWearableAdapterAvailable } from './wearable-adapters.js';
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

export function parseGarminDaily(day: string, data: unknown) {
  if (!isGarminDay(day) || !object(data) || 'error' in data || 'errors' in data || data.calendarDate !== day
      || typeof data.totalSteps !== 'number' || !Number.isSafeInteger(data.totalSteps)
      || data.totalSteps < 0 || data.totalSteps > 200_000) throw new GarminError('invalid-response');
  const row = createBasicWearableRow('garmin', day);
  row.steps = data.totalSteps;
  return row;
}

export const garminToday = () => new Date().toISOString().slice(0, 10);
export const shiftGarminDay = (day: string, n: number) => new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
export function garminDays(start: string, end: string) {
  if (!isGarminDay(start) || !isGarminDay(end) || start > end || end > garminToday()
      || Date.parse(end) - Date.parse(start) >= 90 * 86400000) throw new GarminError('invalid-input');
  return (Date.parse(end) - Date.parse(start)) / 86400000 + 1;
}
export interface GarminRange extends GarminRead {
  accountId: number;
  commit: (rows: ReturnType<typeof parseGarminDaily>[], last: string) => Promise<void>;
}
export async function fetchGarminDailyRange(context: GarminRange, start: string, end: string) {
  const count = garminDays(start, end);
  const { profileId, displayName } = await fetchGarminPersonalInfo(context);
  if (profileId !== context.accountId) throw new GarminError('account-mismatch');
  const rows = [];
  let chunk = [];
  for (let i = 0; i < count; i++) {
    const day = shiftGarminDay(start, i);
    const data = await read(garminSummaryUrl(displayName, day), context);
    // A bodyless 204 is unresolved until Garmin confirms missing-day semantics.
    chunk.push(parseGarminDaily(day, data));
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

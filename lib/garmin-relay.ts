import {
  GARMIN_CONTRACT_VERSION, hasGarminSummary, isGarminDay, isGarminDisplayName, isGarminProfileId,
} from '../shared/garmin-contract.js';
import {
  GarminFailure, garminFailureResponse, garminObject, garminStep, handleGarminAuthRequest, readGarminConfig,
} from './garmin-auth.js';
import {
  isGetbasedOperatedRelayHost, proxyCorsHeaders, validateGarminDataRequest,
  type ProxyCaller, type ProxyRelayRequest, type ProxyValidation,
} from './proxy-policy.js';
import { proxyJsonResponse } from './proxy-response.js';

export { GARMIN_ACTIONS } from '../shared/garmin-contract.js';

export function garminDevCaller(req: import('node:http').IncomingMessage): ProxyCaller {
  // The dev server accepts direct HTTP only. Never trust forwarded origins or client IDs.
  const host = req.headers.host ?? '';
  const url = new URL(`http://${host}/api/proxy`);
  if (url.host !== host.toLowerCase() && `${url.host}:80` !== host.toLowerCase()) throw new Error('Invalid Host');
  return { url: url.href, headers: new Headers({ host, origin: req.headers.origin ?? '',
    'x-forwarded-for': req.socket.remoteAddress || 'unknown-client' }) };
}

export async function handleDevGarminRelay(payload: Record<string, unknown>, caller: ProxyRelayRequest,
  env: Record<string, unknown>, bytes: number, classify: (input: unknown) => ProxyValidation<{ operation: string }>) {
  const { enforceProxyRateLimit } = await import('./proxy-rate-limit.js');
  const limit = await enforceProxyRateLimit(caller, { allowInstanceFallback: !isGetbasedOperatedRelayHost(caller) });
  if (limit.unavailable || limit.limited) {
    return proxyJsonResponse(caller, limit.unavailable ? 503 : 429,
      { code: limit.unavailable ? 'deployment-unavailable' : 'rate-limited' },
      () => ({ 'Retry-After': String(limit.retryAfterSeconds) }));
  }
  const classified = classify(payload);
  if (!classified.ok) return proxyJsonResponse(caller, 400, { error: classified.error });
  return handleGarminRelay(payload, caller, env, bytes);
}

function allowedCaller(req: ProxyCaller): boolean {
  return !isGetbasedOperatedRelayHost(req) && req.headers.get('origin') === new URL(req.url).origin;
}

export function garminDeployment(req: ProxyCaller, env: Record<string, unknown>) {
  return allowedCaller(req) && hasGarminSummary(GARMIN_CONTRACT_VERSION) ? readGarminConfig(env) : null;
}

function optionalRecord(value: unknown): Record<string, unknown> | null {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new GarminFailure(502, 'contract-failure');
  return value as Record<string, unknown>;
}

function metric(value: unknown, min: number, max: number, integer = false): number | null {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max
      || (integer && !Number.isInteger(value))) throw new GarminFailure(502, 'contract-failure');
  return value;
}

function roundTenths(value: number | null): number | null {
  return value === null ? null : Math.round(value * 10) / 10;
}

function projectRange<T extends object>(value: unknown, start: string, end: string,
  project: (row: Record<string, unknown>, calendarDate: string) => T | null,
  dateField: 'calendarDate' | 'summaryDate' = 'calendarDate') {
  if (value == null) return { days: [] };
  if (!Array.isArray(value)) throw new GarminFailure(502, 'contract-failure');
  const seen = new Set<string>();
  const days: ({ calendarDate: string } & T)[] = [];
  for (const item of value as unknown[]) {
    const row = optionalRecord(item);
    const calendarDate = row?.[dateField];
    if (!row || !isGarminDay(calendarDate) || calendarDate < start || calendarDate > end || seen.has(calendarDate)) {
      throw new GarminFailure(502, 'contract-failure');
    }
    seen.add(calendarDate);
    const metrics = project(row, calendarDate);
    if (metrics !== null) days.push({ calendarDate, ...metrics });
  }
  return { days: days.sort((a, b) => a.calendarDate.localeCompare(b.calendarDate)) };
}

function projectSummary(row: Record<string, unknown>) {
  const movement = optionalRecord(row.movement);
  const steps = optionalRecord(movement?.steps);
  const heartRate = optionalRecord(row.heartRate);
  const stress = optionalRecord(row.stress);
  const highStressMillis = metric(stress?.highStressDurationInMillis, 0, 86_400_000);
  return {
    steps: metric(steps?.value, 0, 200_000, true),
    restingHeartRate: metric(heartRate?.restingValue, 20, 250),
    minHeartRate: metric(heartRate?.minValue, 20, 250),
    maxHeartRate: metric(heartRate?.maxValue, 20, 250),
    avgStressLevel: metric(stress?.avgLevel, 0, 100),
    highStressSeconds: highStressMillis === null ? null : highStressMillis / 1_000,
  };
}

function projectWeight(row: Record<string, unknown>, calendarDate: string) {
  let record = row.latestWeight;
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    const { allWeightMetrics } = row;
    if (allWeightMetrics == null) return null;
    if (!Array.isArray(allWeightMetrics)) throw new GarminFailure(502, 'contract-failure');
    if (allWeightMetrics.length === 0) return null;
    record = allWeightMetrics.at(-1);
  }
  const weight = optionalRecord(record);
  if (!weight || (Object.hasOwn(weight, 'calendarDate') && weight.calendarDate !== calendarDate)) {
    throw new GarminFailure(502, 'contract-failure');
  }
  const grams = metric(weight.weight, 20_000, 500_000);
  return {
    weightKg: grams === null ? null : Math.round(grams / 10) / 100,
    bodyFatPct: roundTenths(metric(weight.bodyFat, 0, 100)),
    muscleMassKg: roundTenths(metric(weight.muscleMass, 0, 200)),
    boneMassKg: roundTenths(metric(weight.boneMass, 0, 20)),
    visceralFat: roundTenths(metric(weight.visceralFat, 0, 60)),
  };
}

function projectSleep(value: unknown, calendarDate: string) {
  const sleep = optionalRecord(value);
  if (!sleep) return { day: null };
  if (sleep.calendarDate !== undefined && sleep.calendarDate !== calendarDate) throw new GarminFailure(502, 'contract-failure');
  const seconds = (value: unknown) => metric(value, 0, 86_400);
  const scores = optionalRecord(sleep.sleepScores);
  const overall = optionalRecord(scores?.overall);
  return { day: {
    calendarDate,
    totalSeconds: seconds(sleep.sleepTimeSeconds),
    deepSeconds: seconds(sleep.deepSleepSeconds),
    lightSeconds: seconds(sleep.lightSleepSeconds),
    remSeconds: seconds(sleep.remSleepSeconds),
    awakeSeconds: seconds(sleep.awakeSleepSeconds),
    avgHeartRate: metric(sleep.avgHeartRate, 20, 250),
    breathingRate: roundTenths(metric(sleep.averageRespirationValue, 4, 40)),
    score: metric(overall?.value, 0, 100, true),
  } };
}

function meanHeartRate(samples: unknown): number | null {
  if (samples == null) return null;
  if (!Array.isArray(samples)) throw new GarminFailure(502, 'contract-failure');
  let total = 0;
  let count = 0;
  for (const pair of samples as unknown[]) {
    if (!Array.isArray(pair) || pair.length !== 2 || !Number.isFinite(pair[0])) {
      throw new GarminFailure(502, 'contract-failure');
    }
    const bpm = metric(pair[1], 20, 250);
    if (bpm !== null) {
      total += bpm;
      count++;
    }
  }
  return count === 0 ? null : roundTenths(total / count);
}

function weightDebugShape(data: Record<string, unknown>) {
  // Shape-only diagnostics for GARMIN_DEBUG=true: key names and lengths, never values.
  const summaries = data.dailyWeightSummaries;
  const first = Array.isArray(summaries) && summaries[0] && typeof summaries[0] === 'object' && !Array.isArray(summaries[0])
    ? summaries[0] as Record<string, unknown> : null;
  const latest = first?.latestWeight;
  const all = first?.allWeightMetrics;
  const lastAll = Array.isArray(all) ? all.at(-1) : undefined;
  return {
    topKeys: Object.keys(data).sort(),
    summaries: Array.isArray(summaries) ? `array:${summaries.length}` : typeof summaries,
    firstKeys: first ? Object.keys(first).sort() : null,
    summaryDateType: first ? typeof first.summaryDate : null,
    latestWeight: latest && typeof latest === 'object' ? Object.keys(latest as object).sort() : typeof latest,
    allWeightMetrics: Array.isArray(all) ? `array:${all.length}`
      : lastAll && typeof lastAll === 'object' ? Object.keys(lastAll as object).sort() : typeof all,
  };
}

function projectGarminData(request: Extract<ReturnType<typeof validateGarminDataRequest>, { ok: true }>,
  data: Record<string, unknown>) {
  const { kind, day, url } = request;
  switch (kind) {
    case 'profile': {
      const { profileId, displayName } = data;
      if (!isGarminProfileId(profileId) || !isGarminDisplayName(displayName)) throw new GarminFailure(502, 'contract-failure');
      return { profileId, displayName };
    }
    case 'summary-day': {
      const { calendarDate, totalSteps } = data;
      if (calendarDate !== day || typeof totalSteps !== 'number' || !Number.isSafeInteger(totalSteps)
          || totalSteps < 0 || totalSteps > 200_000) throw new GarminFailure(502, 'contract-failure');
      return { calendarDate, totalSteps };
    }
    case 'summaries-range': {
      const { searchParams } = new URL(url);
      return projectRange(data.data, searchParams.get('startDate')!, searchParams.get('endDate')!, projectSummary);
    }
    case 'hrv-range': {
      const [start, end] = new URL(url).pathname.split('/').slice(-2);
      return projectRange(data.hrvSummaries, start!, end!, row => ({
        lastNightAvg: roundTenths(metric(row.lastNightAvg, 1, 300)),
      }));
    }
    case 'weight-range': {
      const { searchParams } = new URL(url);
      const projected = projectRange(data.dailyWeightSummaries, searchParams.get('startDate')!, searchParams.get('endDate')!, projectWeight, 'summaryDate');
      if (process.env.GARMIN_DEBUG === 'true') {
        console.log('[garmin] weight-range-debug', JSON.stringify({ ...weightDebugShape(data), days: projected.days.length }));
      }
      return projected;
    }
    case 'sleep-day':
      return projectSleep(data.dailySleepDTO, day);
    case 'heart-rate-day':
      if (data.calendarDate != null && data.calendarDate !== day) throw new GarminFailure(502, 'contract-failure');
      return { day: {
        calendarDate: day,
        restingHeartRate: metric(data.restingHeartRate, 20, 250),
        minHeartRate: metric(data.minHeartRate, 20, 250),
        maxHeartRate: metric(data.maxHeartRate, 20, 250),
        averageHeartRate: meanHeartRate(data.heartRateValues),
      } };
  }
}

export async function handleGarminRelay(payload: Record<string, unknown>, req: ProxyRelayRequest,
  env: Record<string, unknown>, bytes: number): Promise<Response> {
  if (!allowedCaller(req)) return proxyJsonResponse(req, 403, {
    code: 'SELF_HOST_ONLY_PROVIDER', error: 'This provider requires a user-controlled deployment.',
  });
  const config = garminDeployment(req, env);
  try {
    const request = Object.hasOwn(payload, 'url') ? validateGarminDataRequest(payload) : null;
    if (request?.ok && request.kind !== 'profile' && request.kind !== 'summary-day'
        && !hasGarminSummary(GARMIN_CONTRACT_VERSION)) throw new GarminFailure(400, 'invalid-input');
    if (!config && !Object.hasOwn(payload, 'garmin_cancel')) throw new GarminFailure(503, 'deployment-unavailable');
    if (!request) return handleGarminAuthRequest(payload, req, config, bytes);
    if (!request.ok) throw new GarminFailure(400, 'invalid-input');
    const { url, headers, kind } = request;
    const text = await garminStep(url, { method: 'GET', headers }, req.signal, 'application/json', undefined, kind === 'summary-day', kind).catch((error: unknown) => {
      if (error instanceof GarminFailure) throw error;
      if (error instanceof Error && 'code' in error && typeof error.code === 'string' && /^PROXY_(REDIRECT_|RESPONSE_TOO_LARGE)/.test(error.code)) {
        throw new GarminFailure(502, 'contract-failure');
      }
      throw error;
    });
    if (text === null) return new Response(null, { status: 204, headers: proxyCorsHeaders(req) });
    let data: Record<string, unknown>;
    try { data = garminObject(text); }
    catch { throw new GarminFailure(502, 'contract-failure'); }
    return proxyJsonResponse(req, 200, projectGarminData(request, data));
  } catch (error) { return garminFailureResponse(req, error); }
}

// @vitest-environment jsdom
import { locks } from 'node:worker_threads';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as data from '../js/data.js';
import { encryptedGetItem, encryptedSetItem } from '../js/crypto.js';
import { state } from '../js/state.js';
import { configureProfileRuntimeDeps, createDefaultProfileData, loadProfile, profileStorageKey, setActiveProfileId } from '../js/profile.js';
import { queueProfileDataWrite } from '../js/profile-data-writes.js';
import { adapterById, applyGarminConfigured, getOAuthClientId, isOAuthAdapterConfigured, metricsForSources } from '../js/wearable-adapters.js';
import { beginConnectCredentials, completeConnectCredentials, disconnectWearable, finalizeCredentialsConnect,
  loadWearableRuntimeConfig, recoverPendingWearableDisconnect, syncNow } from '../js/wearables-connect.js';
import { readGarminVault } from '../js/wearables-credential-vault.js';
import { getMeta, setMeta, upsertDaily } from '../js/wearables-store.js';
import { openWearableDetail } from '../js/wearables-detail-modal.js';
import { parseGarminHeartRateDay, parseGarminSummaries } from '../js/wearables-garmin.js';
import { computeWearableSummary } from '../js/wearables-summary-model.js';
import { renderWearableStrip } from '../js/wearables.js';

vi.mock('../shared/garmin-contract.js', async original => ({
  ...await original<typeof import('../shared/garmin-contract.js')>(), GARMIN_CONTRACT_VERSION: 'summary-v3',
}));

Object.defineProperty(navigator, 'locks', { value: locks, configurable: true });

let serial = 0, a: string, b: string;
const key = (profile: string) => profileStorageKey(profile, 'imported');
const remote = vi.fn<typeof fetch>();
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
beforeEach(async () => {
  localStorage.clear(); applyGarminConfigured(true);
  vi.stubGlobal('fetch', remote.mockReset());
  a = `garmin-owner-${++serial}`; b = `${a}-other`;
  for (const id of [a, b]) await encryptedSetItem(key(id), JSON.stringify({ ...createDefaultProfileData(), contextNotes: id }));
  const previous = configureProfileRuntimeDeps({ invalidateProfileContextCache: null, reloadProfileRuntimeShell: null, refreshProfileWearables: null });
  await loadProfile(a);
  return () => { configureProfileRuntimeDeps(previous); };
});
afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('blocks Garmin operations with a foreign selector and during the real ID-before-data handoff', async () => {
  const journal = 'pending-profile-disconnect:v1:garmin';
  await setMeta(b, journal, { adapterId: 'garmin', deleteData: true });
  const root = state.importedData, before = structuredClone(root);
  const stored = await Promise.all([encryptedGetItem(key(a)), encryptedGetItem(key(b))]);
  async function blocked() {
    await expect(beginConnectCredentials()).rejects.toThrow('cancelled');
    await expect(syncNow('garmin')).rejects.toThrow('disconnected');
    await expect(disconnectWearable('garmin')).rejects.toThrow('Profile changed');
    expect(await recoverPendingWearableDisconnect(b, root)).toBe(false);
    expect(await getMeta(b, journal)).toBeTruthy();
    for (const id of [a, b]) expect(await readGarminVault(id)).toEqual({ version: 0, token: null, accountId: null });
    expect(await Promise.all([encryptedGetItem(key(a)), encryptedGetItem(key(b))])).toEqual(stored);
    expect(root).toEqual(before); expect(remote).not.toHaveBeenCalled();
  }
  setActiveProfileId(b); await blocked();
  const entered = deferred(), release = deferred();
  configureProfileRuntimeDeps({ invalidateProfileContextCache: async () => { entered.resolve(); await release.promise; } });
  const loading = loadProfile(b);
  try { await entered.promise; expect(state.currentProfile).toBe(b); expect(state.importedData).toBe(root); await blocked(); }
  finally { release.resolve(); await loading; }
});

it.each(['queued', 'published', 'replaced'])('preserves concurrent edits when switching during a %s login save', async phase => {
  remote.mockResolvedValueOnce(Response.json({ kind: 'authorized', access_token: 'synthetic', token_type: 'Bearer', expires_in: 3600 }))
    .mockResolvedValueOnce(Response.json({ profileId: 77, displayName: 'synthetic' }));
  const handle = await beginConnectCredentials();
  await completeConnectCredentials(handle, 'test@example.test', 'synthetic');
  localStorage.removeItem('garmin-next:v1');
  const entered = deferred(), release = deferred();
  const save = data.saveImportedDataForProfile;
  const spy = vi.spyOn(data, 'saveImportedDataForProfile').mockImplementationOnce(async (...args) => {
    const pending = save(...args);
    if (phase !== 'queued') expect(await pending).toBe(true);
    entered.resolve(); await release.promise;
    return pending;
  });
  const lock = phase === 'queued' ? queueProfileDataWrite(a, () => release.promise) : undefined;
  const result = expect(finalizeCredentialsConnect(handle)).rejects.toThrow('cancelled');
  await entered.promise;
  try {
    await loadProfile(b);
    const latest = JSON.parse((await encryptedGetItem(key(a)))!);
    latest.contextNotes = 'newer edit';
    if (phase === 'replaced') latest.wearableConnections.garmin = { credentialGeneration: 99 };
    await encryptedSetItem(key(a), JSON.stringify(latest));
  } finally { release.resolve(); await lock; await result; }
  expect(spy).toHaveBeenCalledTimes(phase === 'queued' ? 1 : 2);
  await loadProfile(a); expect(state.importedData.contextNotes).toBe('newer edit');
  expect(state.importedData.wearableConnections?.garmin?.credentialGeneration).toBe(phase === 'replaced' ? 99 : undefined);
  expect((await readGarminVault(a)).token).toBeNull();
  await loadProfile(b); expect(state.importedData.contextNotes).toBe(b);
  expect(state.importedData.wearableConnections?.garmin).toBeUndefined();
});

it('caches a redirected pre-Garmin OAuth config across Settings and scheduler callers', async () => {
  const legacy = Response.json({ overrides: { google_health: 'legacy-id' }, configured: { google_health: true } });
  Object.defineProperty(legacy, 'redirected', { value: true });
  remote.mockResolvedValueOnce(legacy);
  for (const waitForFetch of [true, false, true]) await loadWearableRuntimeConfig({ waitForFetch });
  expect(remote).toHaveBeenCalledOnce(); expect(remote.mock.calls[0]?.[1]?.redirect).toBe('follow');
  expect(getOAuthClientId('google_health')).toBe('legacy-id'); expect(isOAuthAdapterConfigured('google_health')).toBe(true);
});

it('renders the Garmin-only full-day mean in the strip without supplying a daytime companion', async () => {
  const day = '2026-01-01';
  const summaries = parseGarminSummaries({ days: [{ calendarDate: day, steps: 4321, minHeartRate: 45, maxHeartRate: 150, avgStressLevel: 0 }] }, day, day);
  const heartRate = parseGarminHeartRateDay(day, { day: { calendarDate: day, restingHeartRate: 55, averageHeartRate: 70 } });
  const sample = { source: 'garmin', date: day, ...summaries.get(day), ...heartRate };
  await upsertDaily(a, sample);
  state.importedData.wearableSummary = computeWearableSummary({ garmin: [sample] }, { garmin: {} }, {}, '2026-01-02');
  expect(metricsForSources(['garmin'])).toEqual(['hrv_rmssd', 'rhr', 'sleep_score', 'steps', 'weight', 'stress_high_min',
    'body_fat_pct', 'muscle_mass_kg', 'bone_mass_kg', 'visceral_fat',
    'sleep_total_min', 'sleep_deep_min', 'sleep_light_min', 'sleep_rem_min', 'sleep_awake_min', 'sleep_hr_avg', 'sleep_breathing_rate',
    'hr_min', 'hr_max', 'stress_avg', 'hr_avg']);
  const summariesEndpoint = 'usersummary-service/v2/dailysummaries';
  const heartRateEndpoint = 'wellness-service/wellness/dailyHeartRate';
  const sleepEndpoint = 'wellness-service/wellness/dailySleepData';
  const weightEndpoint = 'weight-service/weight/dateRange';
  expect(adapterById('garmin')?.metrics).toEqual({
    steps: { endpoint: summariesEndpoint, field: 'movement.steps.value' },
    hrv_rmssd: { endpoint: 'hrv-service/hrv/daily', field: 'hrvSummaries.lastNightAvg' },
    rhr: { endpoint: heartRateEndpoint, field: 'restingHeartRate' },
    hr_min: { endpoint: summariesEndpoint, field: 'heartRate.minValue' },
    hr_max: { endpoint: summariesEndpoint, field: 'heartRate.maxValue' },
    hr_avg: { endpoint: heartRateEndpoint, field: 'averageHeartRate' },
    stress_avg: { endpoint: summariesEndpoint, field: 'stress.avgLevel' },
    stress_high_min: { endpoint: summariesEndpoint, field: 'stress.highStressDurationInMillis' },
    sleep_score: { endpoint: sleepEndpoint, field: 'dailySleepDTO.sleepScores.overall.value' },
    sleep_total_min: { endpoint: sleepEndpoint, field: 'dailySleepDTO.sleepTimeSeconds', transform: 'sec→min' },
    sleep_deep_min: { endpoint: sleepEndpoint, field: 'dailySleepDTO.deepSleepSeconds', transform: 'sec→min' },
    sleep_light_min: { endpoint: sleepEndpoint, field: 'dailySleepDTO.lightSleepSeconds', transform: 'sec→min' },
    sleep_rem_min: { endpoint: sleepEndpoint, field: 'dailySleepDTO.remSleepSeconds', transform: 'sec→min' },
    sleep_awake_min: { endpoint: sleepEndpoint, field: 'dailySleepDTO.awakeSleepSeconds', transform: 'sec→min' },
    sleep_hr_avg: { endpoint: sleepEndpoint, field: 'dailySleepDTO.avgHeartRate' },
    sleep_breathing_rate: { endpoint: sleepEndpoint, field: 'dailySleepDTO.averageRespirationValue' },
    weight: { endpoint: weightEndpoint, field: 'weightKg' },
    body_fat_pct: { endpoint: weightEndpoint, field: 'bodyFatPct' },
    muscle_mass_kg: { endpoint: weightEndpoint, field: 'muscleMassKg' },
    bone_mass_kg: { endpoint: weightEndpoint, field: 'boneMassKg' },
    visceral_fat: { endpoint: weightEndpoint, field: 'visceralFat' },
  });
  expect(state.importedData.wearableSummary.metrics).not.toHaveProperty('hr_day');
  document.body.innerHTML = '<div id="modal-overlay" class="modal-overlay"><div id="detail-modal" class="modal"></div></div>' + renderWearableStrip();
  for (const id of ['steps', 'hr_min', 'hr_max', 'stress_avg']) expect(document.querySelector(`[data-wearable-metric="${id}"]`)).not.toBeNull();
  expect(document.querySelector('[data-wearable-metric="hr_day"]')).toBeNull();
  const averageCard = document.querySelector('[data-wearable-metric="hr_avg"]');
  expect(averageCard?.textContent).toContain('24h avg');
  expect(averageCard?.textContent).toMatch(/70\s*bpm/);
  await openWearableDetail('rhr');
  const detail = document.getElementById('detail-modal')?.textContent;
  expect(detail).toContain('55 bpm');
  expect(detail).not.toContain('Daytime HR (latest)');
  expect(detail).not.toContain('70 bpm');
});

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WearableProfileMutation } from '../js/wearable-persistence-types.js';
import * as store from '../js/wearables-store.js';
import { buildWearablesSettingsSnapshot } from '../js/wearables-settings-view.js';
import { applyGarminConfigured, isWearableAdapterAvailable } from '../js/wearable-adapters.js';
import { backfillWearable, beginConnectCredentials, cancelCredentialsConnect, completeConnectCredentials,
  disconnectWearable, finalizeCredentialsConnect, getConnection, listConnectedSources, loadWearableRuntimeConfig,
  recoverIfL1Empty, recoverPendingWearableDisconnect, syncNow, syncStaleWearablesNow } from '../js/wearables-connect.js';
import { countSource, getDaily, getMeta, openWearablesDB, setMeta, updateMetaVersioned } from '../js/wearables-store.js';
import { garminBindingKey, garminCompletionKey, garminPendingKey, garminSyncKeys, markLocalWearableCredential,
  readGarminVault, replaceGarminVault, wearableCredentialGenerationKey } from '../js/wearables-credential-vault.js';
import { garminDailySummariesUrl, garminHeartRateDayUrl, garminHrvRangeUrl, garminProfileUrl, garminSleepDayUrl,
  garminWeightRangeUrl } from '../shared/garmin-contract.js';
import { garminDays, shiftGarminDay } from '../js/wearables-garmin.js';

const fixture = vi.hoisted(() => ({ profile: '', data: {} as WearableProfileMutation,
  save: vi.fn(async (_id: string, _data: WearableProfileMutation) => true), notify: vi.fn() }));
vi.mock('../js/data.js', () => ({ saveImportedData: vi.fn(), saveImportedDataForProfile: fixture.save }));
vi.mock('../js/state.js', () => ({ state: { get importedData() { return fixture.data; }, get currentProfile() { return fixture.profile; } } }));
vi.mock('../js/profile.js', () => ({ getActiveProfileId: () => fixture.profile,
  isActiveProfileDataOwner: (profile: string, data: unknown) => fixture.profile === profile && fixture.data === data }));
vi.mock('../js/utils.js', () => ({ showNotification: fixture.notify, isDebugMode: () => false }));
vi.mock('../shared/garmin-contract.js', async original => ({
  ...await original<typeof import('../shared/garmin-contract.js')>(), GARMIN_CONTRACT_VERSION: 'summary-v3',
}));

const today = '2026-04-01', cursor = 'last-sync:garmin', key = wearableCredentialGenerationKey('garmin');
const grant = { kind: 'authorized', access_token: 'new-secret', token_type: 'Bearer', expires_in: 3600 };
const identity = { profileId: 77, displayName: 'private_name' };
const weightDay = { calendarDate: today, weightKg: 74.23, bodyFatPct: 18.4, muscleMassKg: 53.6, boneMassKg: 3.1, visceralFat: 7.2 };
const remote = vi.fn<typeof fetch>();
const days: string[] = [];
let profile: string, serial = 0;
let daily: (day: string) => Response | Promise<Response>;
const measured = (calendarDate: string) => Response.json({ day: { calendarDate, restingHeartRate: 55, averageHeartRate: 70 } });
const empty = () => new Response(null, { status: 204 });
const meta = (name: string) => getMeta(profile, name);
const vault = () => readGarminVault(profile);
const connection = () => getConnection('garmin');
function delayedResponse() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}
async function login() {
  const handle = await beginConnectCredentials();
  await completeConnectCredentials(handle, 'test@example.test', 'password');
  return handle;
}
async function seed() {
  const generation = await replaceGarminVault(profile, 0, 77, { accessToken: 'old-secret', expiresAt: Date.now() + 3600000 }, () => {});
  markLocalWearableCredential(profile, 'garmin', generation);
  fixture.data.wearableConnections = { garmin: { credentialGeneration: generation, hasStoredCredentials: true, connectedAt: Date.now(), lastSyncAt: 0 } };
}
beforeEach(() => {
  profile = fixture.profile = `garmin-test-${++serial}`;
  fixture.data = { wearableConnections: {} };
  fixture.save.mockReset(); fixture.notify.mockClear();
  vi.useFakeTimers({ now: Date.parse(`${today}T12:00Z`), toFake: ['Date'] });
  localStorage.clear();
  days.length = 0;
  daily = measured;
  applyGarminConfigured(true);
  vi.stubGlobal('fetch', remote.mockReset().mockImplementation(async (_url, init) => {
    vi.setSystemTime(Date.now() + 1000);
    const request: Record<string, unknown> = JSON.parse(String(init?.body));
    if (request.wearable_runtime_config) return Response.json({ configured: { garmin: true } });
    if (request.garmin_credentials) return Response.json(grant);
    if (typeof request.url !== 'string') throw new Error('Unexpected request');
    if (request.url === garminProfileUrl()) return Response.json(identity);
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === '/usersummary-service/v2/dailysummaries') {
      const start = searchParams.get('startDate')!;
      const count = garminDays(start, searchParams.get('endDate')!);
      return Response.json({ days: Array.from({ length: count }, (_, i) => ({
        calendarDate: shiftGarminDay(start, i), steps: 1000, minHeartRate: 45, maxHeartRate: 140, avgStressLevel: 0,
      })) });
    }
    if (pathname.startsWith('/hrv-service/hrv/daily/')) return Response.json({ days: [] });
    if (pathname === '/weight-service/weight/dateRange') {
      return Response.json({ days: searchParams.get('endDate') === today ? [weightDay] : [] });
    }
    if (pathname.endsWith(`/dailySleepData/${identity.displayName}`)) return Response.json({ day: null });
    if (pathname.endsWith(`/dailyHeartRate/${identity.displayName}`)) {
      const day = searchParams.get('date')!;
      days.push(day);
      return daily(day);
    }
    throw new Error('Unexpected Garmin endpoint');
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('clears failed or malformed capabilities and retries the runtime fetch', async () => {
  remote.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json({ configured: {} }))
    .mockResolvedValueOnce(Response.json({ configured: { garmin: 'true' } }));
  for (const expected of [false, false, false, true]) {
    await loadWearableRuntimeConfig({ waitForFetch: true });
    expect(isWearableAdapterAvailable('garmin')).toBe(expected);
  }
  expect(remote).toHaveBeenCalledTimes(4);
});

it('publishes only durable metadata, encrypts the vault, binding and history, then overlaps seven days', async () => {
  const handle = await login();
  expect(connection()).toBeNull();
  fixture.save.mockImplementationOnce(async (id, data) => {
    expect(id).toBe(profile); expect(data).toBe(fixture.data);
    expect(listConnectedSources()).toEqual({}); expect(fixture.notify).not.toHaveBeenCalled();
    return true;
  });
  const result = await finalizeCredentialsConnect(handle);
  expect(result.generation).toBe(1);
  const start = '2026-01-02';
  expect(await result.history).toMatchObject({ startDate: start, endDate: today, daysChecked: 90, rows: 90 });
  expect(remote).toHaveBeenCalledTimes(186);
  expect(remote.mock.calls.slice(2).map(([, init]) => JSON.parse(String(init?.body)).url)).toEqual([
    garminProfileUrl(), garminDailySummariesUrl(start, today), garminHrvRangeUrl(start, today), garminWeightRangeUrl(start, today),
    ...Array.from({ length: 90 }, (_, i) => shiftGarminDay(start, i)).flatMap(day => [
      garminSleepDayUrl(identity.displayName, day), garminHeartRateDayUrl(identity.displayName, day),
    ]),
  ]);
  expect(await vault()).toMatchObject({ version: 1, accountId: 77, token: { accessToken: 'new-secret' } });
  expect(JSON.stringify([fixture.data, fixture.notify.mock.calls])).not.toMatch(/private_name|profileId|accountId|secret|password|example.test|expiresAt/);
  expect(fixture.data.wearableSummary?.sources?.garmin).toBeDefined();
  for (const name of [garminBindingKey, 'credential-vault-record:v1:garmin']) expect(await meta(name)).toHaveProperty('ciphertext');
  const db = await openWearablesDB(profile);
  const request = db.transaction('daily-metrics').objectStore('daily-metrics').get(['garmin', today]);
  const raw: unknown = await new Promise(resolve => { request.onsuccess = () => resolve(request.result); });
  expect(raw).toHaveProperty('_devicePayload'); expect(raw).not.toHaveProperty('steps');
  expect(await getDaily(profile, 'garmin', today)).toMatchObject({ steps: 1000, rhr: 55, hr_avg: 70, hr_day: null, hr_min: 45, hr_max: 140,
    stress_avg: 0, weight: 74.23, body_fat_pct: 18.4, muscle_mass_kg: 53.6, bone_mass_kg: 3.1, visceral_fat: 7.2 });
  expect(await getDaily(profile, 'garmin', start)).toMatchObject({
    weight: null, body_fat_pct: null, muscle_mass_kg: null, bone_mass_kg: null, visceral_fat: null,
  });
  expect(fixture.data.wearableSummary?.metrics?.stress_avg).toMatchObject({ primarySource: 'garmin', latest: 0 });
  expect(await syncNow('garmin')).toMatchObject({ daysChecked: 7, startDate: '2026-03-26', rows: 7 });
  expect(await countSource(profile, 'garmin')).toBe(90);
});

it('discards an incomplete chunk and resumes before the overlap even when the profile looks fresh', async () => {
  await seed();
  daily = day => days.length === 10 ? new Response(null, { status: 403 }) : measured(day);
  await expect(backfillWearable('garmin', 16)).rejects.toMatchObject({ status: 403, resumeDate: '2026-03-24' });
  expect(await meta(garminPendingKey)).toEqual({ generation: 1, startDate: '2026-03-17', endDate: today, rows: 7, nextDate: '2026-03-24' });
  expect(await countSource(profile, 'garmin')).toBe(7);
  expect(await meta(cursor)).toBeNull(); expect(connection()?.lastSyncAt).toBe(0);
  expect(fixture.data.wearableSummary).toBeUndefined();
  fixture.data = structuredClone(fixture.data); connection()!.lastSyncAt = Date.now();
  await syncStaleWearablesNow();
  expect(days[10]).toBe('2026-03-24'); expect(days).toHaveLength(19);
  expect(await meta(cursor)).toMatchObject({ generation: 1, daysChecked: 16, rows: 16 });
  expect(await meta(garminPendingKey)).toBeNull();
});

it('rejects invalid lengths before writing pending state and never replays a password on expiry', async () => {
  await seed();
  for (const length of [0, 91, -1, 2.5, NaN]) await expect(backfillWearable('garmin', length)).rejects.toThrow('invalid-input');
  expect(await meta(garminPendingKey)).toBeNull();
  vi.setSystemTime(Date.now() + 3540000);
  await expect(syncNow('garmin')).rejects.toThrow('needs-reauth');
  expect(connection()?.needsReauth).toBe(true);
  expect(remote).not.toHaveBeenCalled();
  expect(await meta(cursor)).toBeNull();
});

it('leaves an existing connection intact on invalid login, then fences old pending work on successful reconnect', async () => {
  await seed();
  daily = () => new Response(null, { status: 403 });
  await expect(backfillWearable('garmin', 2)).rejects.toMatchObject({ status: 403 });
  const first = await beginConnectCredentials();
  remote.mockResolvedValueOnce(Response.json({ code: 'invalid-credentials' }, { status: 401 }));
  await expect(completeConnectCredentials(first, 'test@example.test', 'password')).rejects.toThrow('invalid-credentials');
  expect(connection()?.needsReauth).toBeFalsy();
  expect((await vault()).token?.accessToken).toBe('old-secret');
  expect(await meta(garminPendingKey)).toMatchObject({ generation: 1 });
  vi.setSystemTime(Date.now() + 1000);
  daily = measured;
  const result = await finalizeCredentialsConnect(await login());
  expect(await result.history).toMatchObject({ rows: 90, daysChecked: 90 });
  expect(await meta(cursor)).toMatchObject({ generation: 2 });
  expect(await meta(garminPendingKey)).toBeNull();
});

it('repairs failed freshness writes without refetching measured days', async () => {
  await seed();
  fixture.save.mockResolvedValueOnce(false);
  await expect(backfillWearable('garmin', 3)).rejects.toThrow('storage-failure');
  expect(connection()?.lastSyncAt).toBe(0);
  expect(await meta(garminCompletionKey)).toEqual(await meta(cursor));
  expect(await meta(garminPendingKey)).toBeNull();
  expect(await syncNow('garmin')).toMatchObject({ daysChecked: 3, rows: 3 });
  expect(await meta(garminCompletionKey)).toBeNull();
  expect(connection()?.lastSyncAt).toBeTruthy();
  expect(await recoverIfL1Empty('garmin')).toMatchObject({ skipped: true });
  expect(days).toHaveLength(3);
});

it.each([undefined, 90])('catches up a resumed old window in bounded passes (requested %s days)', async requested => {
  await seed();
  await setMeta(profile, garminPendingKey, { generation: 1, nextDate: '2025-12-31', startDate: '2025-12-31', endDate: '2026-01-01', rows: 0 });
  await expect(requested ? backfillWearable('garmin', requested) : syncNow('garmin'))
    .resolves.toMatchObject({ rows: 92, daysChecked: 92, endDate: today });
  expect(new Set(days).size).toBe(92); expect(days).toHaveLength(92); expect(days.at(-1)).toBe(today);
  expect(await meta(cursor)).toMatchObject({ endDate: today });
});

it.each([401, 403, 429, 500])('does not advance coverage on HTTP %i', async status => {
  await seed();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  daily = () => {
    if (status === 500 && days.length === 1) {
      vi.useFakeTimers({ now: Date.now(), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      setImmediate(() => vi.advanceTimersByTime(1000));
    }
    return new Response(null, { status });
  };
  await expect(syncNow('garmin')).rejects.toMatchObject(status === 401 ? { code: 'needs-reauth' } : { status });
  expect(!!connection()?.needsReauth).toBe(status === 401);
  expect(connection()?.lastSyncAt).toBe(0); expect(await meta(cursor)).toBeNull();
  expect(days).toHaveLength(status === 500 ? 2 : 1);
  expect(fixture.notify).toHaveBeenCalledOnce();
  if (status === 429) expect(localStorage.getItem('garmin-cooldown:v1')).toBe(String(Date.now() + 60000));
});

it.each(['profile', 'marker', 'throw'])('restores the previous connection behind a new fence on %s failure', async failure => {
  await seed();
  const handle = await login();
  if (failure === 'profile') fixture.save.mockResolvedValueOnce(false);
  if (failure === 'throw') fixture.save.mockRejectedValueOnce(new Error('private'));
  if (failure === 'marker') {
    const set = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, 'setItem').mockImplementation((k, v) => {
      if (k.includes('credential-local:') && v === '2') throw new Error('quota');
      set(k, v);
    });
  }
  await expect(finalizeCredentialsConnect(handle)).rejects.toThrow('storage-failure');
  expect(await vault()).toMatchObject({ version: 3, token: { accessToken: 'old-secret' } });
  expect(connection()?.credentialGeneration).toBe(3); expect(listConnectedSources()).toHaveProperty('garmin');
  expect(fixture.notify).not.toHaveBeenCalled(); expect(days).toHaveLength(0);
});

it.each(['switch', 'disconnect', 'replace'])('rejects a delayed account lookup after %s', async action => {
  const handle = await login();
  const gate = delayedResponse();
  remote.mockImplementationOnce(() => gate.promise);
  const rejected = expect(finalizeCredentialsConnect(handle)).rejects.toThrow('cancelled');
  await vi.waitFor(() => expect(remote).toHaveBeenCalledTimes(2));
  if (action === 'switch') fixture.data = { wearableConnections: {} };
  if (action === 'disconnect') await disconnectWearable('garmin');
  if (action === 'replace') cancelCredentialsConnect(await beginConnectCredentials());
  gate.resolve(Response.json(identity)); await rejected;
  expect(connection()).toBeNull(); expect((await vault()).token).toBeNull();
  expect(fixture.notify).not.toHaveBeenCalled();
});

it.each(['switch', 'disconnect', 'replace'])('rolls back a delayed profile save on %s and suppresses stale notices', async action => {
  const handle = await login();
  const gate = delayedResponse();
  fixture.save.mockImplementationOnce(async () => (await gate.promise).ok);
  const pending = expect(finalizeCredentialsConnect(handle)).rejects.toThrow('cancelled');
  await vi.waitFor(() => expect(fixture.save).toHaveBeenCalledOnce());
  const original = fixture.data;
  if (action === 'switch') { fixture.profile = 'other'; fixture.data = { wearableConnections: {} }; }
  const disconnect = action === 'disconnect' ? disconnectWearable('garmin') : undefined;
  const replacement = action === 'replace' ? beginConnectCredentials() : undefined;
  gate.resolve(empty()); await pending; await disconnect;
  if (replacement) cancelCredentialsConnect(await replacement);
  expect((await vault()).token).toBeNull();
  expect(original.wearableConnections?.garmin).toBeUndefined();
  expect(connection()).toBeNull();
  expect(fixture.save.mock.calls.every(([id]) => id === profile)).toBe(true);
  expect(fixture.save.mock.calls[1]?.[1]).not.toBe(original);
  expect(fixture.notify).not.toHaveBeenCalled(); expect(days).toHaveLength(0);
});

it('aborts queued commits after a new generation even on a valid heart-rate response', async () => {
  await seed();
  daily = async calendarDate => { await replaceGarminVault(profile, 1, 77, null, () => {}); return measured(calendarDate); };
  await expect(backfillWearable('garmin', 1)).rejects.toThrow('disconnected');
  expect((await updateMetaVersioned(profile, key, 1, { [cursor]: {} })).saved).toBe(false);
  expect(await meta(cursor)).toBeNull(); expect(connection()?.lastSyncAt).toBe(0);
});

it('fences active reads immediately and resolves a failed disconnect journal before reconnect', async () => {
  await seed();
  const gate = delayedResponse();
  daily = () => gate.promise;
  const rejected = expect(syncNow('garmin')).rejects.toThrow(/disconnected|cancelled/);
  await vi.waitFor(() => expect(days).toHaveLength(1));
  fixture.save.mockResolvedValueOnce(false);
  await expect(disconnectWearable('garmin')).rejects.toThrow('could not be persisted');
  gate.resolve(measured(today)); await rejected;
  expect(await countSource(profile, 'garmin')).toBe(0); expect(fixture.notify).not.toHaveBeenCalled();
  const journal = 'pending-profile-disconnect:v1:garmin';
  expect(await meta(journal)).toBeTruthy();
  cancelCredentialsConnect(await beginConnectCredentials());
  expect(await meta(journal)).toBeNull();
});

it('retains the encrypted account binding only on keep-data, and purges locally even when disabled', async () => {
  await seed(); await backfillWearable('garmin', 1);
  await disconnectWearable('garmin', { deleteData: false });
  expect(await vault()).toEqual({ version: 2, accountId: 77, token: null });
  expect(buildWearablesSettingsSnapshot(profile, false).garminGeneration).toBe(2);
  expect(await countSource(profile, 'garmin')).toBe(1);
  for (const name of garminSyncKeys) expect(await meta(name)).toBeNull();
  const handle = await login();
  remote.mockResolvedValueOnce(Response.json({ ...identity, profileId: 78 }));
  await expect(finalizeCredentialsConnect(handle)).rejects.toThrow('account-mismatch');
  applyGarminConfigured(false);
  await disconnectWearable('garmin');
  expect(await vault()).toEqual({ version: 3, accountId: null, token: null });
  expect(await countSource(profile, 'garmin')).toBe(0);
});

it('stops on an unresolved 204 between valid days without covering an existing row', async () => {
  await seed(); await backfillWearable('garmin', 3);
  const before = await meta(cursor), freshness = connection()?.lastSyncAt;
  days.length = 0;
  daily = calendarDate => calendarDate === '2026-03-31' ? empty() : Response.json({ day: { calendarDate, restingHeartRate: 42 } });
  await expect(backfillWearable('garmin', 3)).rejects.toThrow('invalid-response');
  expect(days).toEqual(['2026-03-30', '2026-03-31']);
  expect(await meta(garminPendingKey)).toMatchObject({ nextDate: '2026-03-30', rows: 0 });
  expect(await meta(cursor)).toEqual(before); expect(connection()?.lastSyncAt).toBe(freshness);
  for (const date of days) expect(await getDaily(profile, 'garmin', date)).toMatchObject({ steps: 1000, rhr: 55 });
});

it.each(['read', 'second save', 'same-ID reload'])('preserves the summary and repairs after %s failure', async fault => {
  await seed();
  const old = { sources: { garmin: { coverageDays: 20 } } };
  fixture.data.wearableSummary = old;
  if (fault === 'second save') fixture.save.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  if (fault === 'read') vi.spyOn(store, 'getDailyRange').mockRejectedValueOnce(new Error('read failed'));
  if (fault === 'same-ID reload') vi.spyOn(store, 'getDailyRange').mockImplementationOnce(async () => {
    fixture.data = structuredClone(fixture.data); return [];
  });
  await expect(backfillWearable('garmin', 3)).rejects.toThrow(/storage-failure|disconnected/);
  expect(fixture.data.wearableSummary).toEqual(old);
  expect(await meta(garminCompletionKey)).toEqual(await meta(cursor));
  fixture.data = structuredClone(fixture.data);
  await syncNow('garmin'); expect(days).toHaveLength(3);
  expect(await meta(garminCompletionKey)).toBeNull();
  expect(fixture.data.wearableSummary?.metrics?.steps?.primarySource).toBe('garmin');
});

it.each(['pending', 'completion'])('fills only missing dates after seven-day %s repair on explicit backfill', async kind => {
  await seed();
  if (kind === 'pending') daily = empty;
  else fixture.save.mockResolvedValueOnce(false);
  await expect(backfillWearable('garmin', 7)).rejects.toThrow();
  daily = measured; days.length = 0;
  expect(await backfillWearable('garmin')).toMatchObject({ daysChecked: 90, rows: 90, startDate: '2026-01-02' });
  const dates = Array.from({ length: 90 }, (_, i) => new Date(Date.UTC(2026, 0, 2 + i)).toISOString().slice(0, 10));
  expect(days).toEqual([...(kind === 'pending' ? dates.slice(-7) : []), ...dates.slice(0, -7)]);
  expect(await meta(cursor)).toMatchObject({ daysChecked: 90, rows: 90 });
});

it('resumes a short window from yesterday and fetches only the uncovered dates of today’s backfill', async () => {
  await seed();
  await setMeta(profile, garminPendingKey, { generation: 1, nextDate: '2026-03-25', startDate: '2026-03-25', endDate: '2026-03-31', rows: 0 });
  await expect(backfillWearable('garmin')).resolves.toMatchObject({ daysChecked: 90, rows: 90 });
  expect(days.slice(0, 9)).toEqual(['2026-03-25', '2026-03-26', '2026-03-27', '2026-03-28', '2026-03-29', '2026-03-30', '2026-03-31', today, '2026-01-02']);
  expect(days).toHaveLength(90); expect(new Set(days).size).toBe(90);
  expect(await meta(cursor)).toMatchObject({ daysChecked: 90, rows: 90 });
});

it('rechecks an older completion marker that treated unresolved days as covered', async () => {
  await seed();
  await setMeta(profile, garminCompletionKey, { generation: 1, startDate: '2026-03-30', endDate: today, rows: 2, daysChecked: 3, at: Date.now() });
  await expect(syncNow('garmin')).resolves.toMatchObject({ daysChecked: 3, rows: 3 });
  expect(days).toEqual(['2026-03-30', '2026-03-31', today]);
  expect(await meta(garminCompletionKey)).toBeNull();
});

it('rejects an old confirmation before invalidating a replacement login or purging its rows', async () => {
  await seed(); const displayed = buildWearablesSettingsSnapshot(profile, false).garminGeneration!;
  const result = await finalizeCredentialsConnect(await login()); await result.history;
  await expect(disconnectWearable('garmin', { expectedGeneration: displayed })).rejects.toThrow('connection changed');
  expect(await vault()).toMatchObject({ version: 2, token: { accessToken: 'new-secret' } });
  expect(await countSource(profile, 'garmin')).toBe(90); expect(connection()?.credentialGeneration).toBe(2);
});

it('offers removal after expiry, failed reconnect, reload and a different account', async () => {
  await seed(); await backfillWearable('garmin', 2);
  const persisted = structuredClone(fixture.data);
  vi.setSystemTime(Date.now() + 3600001); fixture.save.mockResolvedValueOnce(false);
  await expect(finalizeCredentialsConnect(await login())).rejects.toThrow('storage-failure');
  fixture.data = persisted;
  const handle = await login(); remote.mockResolvedValueOnce(Response.json({ ...identity, profileId: 78 }));
  await expect(finalizeCredentialsConnect(handle)).rejects.toThrow('account-mismatch');
  const snapshot = buildWearablesSettingsSnapshot(profile, false);
  const row = snapshot.groups.flatMap(g => g.rows).find(r => r.id === 'garmin');
  expect(row?.primaryAction?.label).toBe('Reconnect'); expect(row?.actions.map(a => a.action)).toEqual(['disconnect']);
  expect(await countSource(profile, 'garmin')).toBe(2);
  await disconnectWearable('garmin', { expectedGeneration: snapshot.garminGeneration! });
  expect(await countSource(profile, 'garmin')).toBe(0); expect((await vault()).accountId).toBeNull();
});

it('replays both journals independently and creates purge tombstones', async () => {
  const ids = ['google_health', 'garmin'];
  fixture.data.changeHistory = ids.map((source, i) => ({ source, type: 'wearable', ts: Date.now() + i, kind: 'trend-flip', metricId: 'steps' }));
  for (const adapterId of ids) await setMeta(profile, `pending-profile-disconnect:v1:${adapterId}`, { adapterId, deleteData: true });
  fixture.save.mockRejectedValueOnce(new Error('failed'));
  expect(await recoverPendingWearableDisconnect(profile, fixture.data)).toBe(true);
  expect(await meta('pending-profile-disconnect:v1:google_health')).toBeTruthy();
  expect(await meta('pending-profile-disconnect:v1:garmin')).toBeNull();
  expect(fixture.data._deleted?.changeHistory).toHaveLength(2);
});

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as data from '../js/data.js';
import { encryptedGetItem, encryptedSetItem } from '../js/crypto.js';
import { state } from '../js/state.js';
import { configureProfileRuntimeDeps, createDefaultProfileData, loadProfile, profileStorageKey, setActiveProfileId } from '../js/profile.js';
import { queueProfileDataWrite } from '../js/profile-data-writes.js';
import { applyGarminConfigured, getOAuthClientId, isOAuthAdapterConfigured, metricsForSources } from '../js/wearable-adapters.js';
import { beginConnectCredentials, completeConnectCredentials, disconnectWearable, finalizeCredentialsConnect,
  loadWearableRuntimeConfig, recoverPendingWearableDisconnect, syncNow } from '../js/wearables-connect.js';
import { readGarminVault } from '../js/wearables-credential-vault.js';
import { getMeta, setMeta } from '../js/wearables-store.js';
import { parseGarminDaily } from '../js/wearables-garmin.js';
import { computeWearableSummary } from '../js/wearables-summary-model.js';
import { renderWearableStrip } from '../js/wearables.js';

vi.mock('../shared/garmin-contract.js', async original => ({
  ...await original<typeof import('../shared/garmin-contract.js')>(), GARMIN_CONTRACT_VERSION: 'summary-v1',
}));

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
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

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

it('advertises only steps and renders a Garmin-only strip from a finalized sample', () => {
  const day = '2026-01-01';
  const sample = parseGarminDaily(day, { calendarDate: day, totalSteps: 4321 });
  state.importedData.wearableSummary = computeWearableSummary({ garmin: [sample] }, { garmin: {} }, {}, '2026-01-02');
  expect(metricsForSources(['garmin'])).toEqual(['steps']);
  expect(renderWearableStrip()).toContain('data-wearable-metric="steps"');
});

import { _base64ToBytes as vaultBytesFromBase64 } from './base64.js';
// wearables-credential-vault.js — always-encrypted, device-local app secrets
//
// Every wearable connection is treated as sensitive. The normal wearable
// connection record lives inside importedData, so it is deliberately
// metadata-only. Access and refresh tokens are encrypted with a non-extractable
// AES-GCM CryptoKey stored in the profile's existing wearable IndexedDB.
//
// Neither the key nor the encrypted token envelope is included in profile
// sync or backups. Moving to another browser therefore requires reconnecting,
// which is preferable to copying a reusable health-data credential.

import type { DeviceLocalEnvelope, WearableDeleteOptions } from './wearable-storage-types.js';
import { isGarminProfileId, isGarminToken } from '../shared/garmin-contract.js';
import type { GarminToken } from './wearables-garmin-auth.js';

interface CredentialInput { accessToken?: unknown; refreshToken?: unknown; credentialGeneration?: unknown }

import {
  bumpMetaVersionAndDelete,
  decryptWearableDeviceLocalValue,
  encryptWearableDeviceLocalValue,
  getMetaVersioned,
  setMetaVersioned,
  updateMetaVersioned,
} from './wearables-store.js';

const RECORD_PREFIX = 'credential-vault-record:v1:';
const GENERATION_PREFIX = 'credential-vault-generation:v1:';
const LOCAL_MARKER_PREFIX = 'labcharts-wearable-credential-local:';
const LOCAL_GENERATION_PREFIX = 'labcharts-wearable-credential-generation:';
const APP_CREDENTIAL_PROFILE_ID = 'credential-vault';

export const VAULTED_CREDENTIAL_ADAPTERS = new Set([
  'oura', 'whoop', 'withings', 'ultrahuman', 'fitbit', 'google_health', 'polar', 'garmin',
]);

export function usesWearableCredentialVault(adapterId: string) {
  return VAULTED_CREDENTIAL_ADAPTERS.has(adapterId);
}

function vaultBytesToBase64(bytes: Uint8Array) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

// General app credentials share the proven non-extractable wearable vault
// primitive but use a dedicated device-local profile database. Including the
// storage key inside the authenticated payload prevents envelope substitution.
export async function encryptDeviceCredential(storageKey: string, plaintext: unknown) {
  const envelope = await encryptWearableDeviceLocalValue(APP_CREDENTIAL_PROFILE_ID, {
    storageKey,
    plaintext: String(plaintext),
  });
  return `d1:${vaultBytesToBase64(envelope.iv)}:${vaultBytesToBase64(new Uint8Array(envelope.ciphertext))}`;
}

export async function decryptDeviceCredential(storageKey: string, value: unknown) {
  if (typeof value !== 'string' || !value.startsWith('d1:')) return null;
  const parts = value.split(':');
  if (parts.length !== 3) return null;
  try {
    const decrypted = await decryptWearableDeviceLocalValue(APP_CREDENTIAL_PROFILE_ID, {
      version: 1,
      iv: vaultBytesFromBase64(parts[1]!),
      ciphertext: vaultBytesFromBase64(parts[2]!),
    });
    return decrypted?.storageKey === storageKey && typeof decrypted.plaintext === 'string'
      ? decrypted.plaintext
      : null;
  } catch {
    return null;
  }
}

export function wearableCredentialDisconnectedError(displayName = 'Wearable') {
  const error: Error & { code?: string } = new Error(`${displayName} is disconnected.`);
  error.code = 'disconnected';
  return error;
}

function recordKey(adapterId: string) {
  return `${RECORD_PREFIX}${adapterId}`;
}

function generationKey(adapterId: string) {
  return `${GENERATION_PREFIX}${adapterId}`;
}

export function wearableCredentialGenerationKey(adapterId: string) {
  return generationKey(adapterId);
}

function normalizedGeneration(value: unknown): number {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : 0;
}

export function hasLocalWearableCredential(profileId: string, adapterId: string, generation: unknown, fallback = false) {
  if (adapterId === 'garmin' && !normalizedGeneration(generation)) return false;
  try {
    const expected = normalizedGeneration(generation);
    const marker = localStorage.getItem(`${LOCAL_MARKER_PREFIX}${profileId}:${adapterId}`);
    const rawCurrent = Number(localStorage.getItem(`${LOCAL_GENERATION_PREFIX}${profileId}:${adapterId}`));
    const current = Number.isSafeInteger(rawCurrent) && rawCurrent >= 0 ? rawCurrent : 0;
    return current === expected && (marker === String(expected) || (expected === 0 && marker === '1'));
  } catch { return fallback; }
}

export function markLocalWearableCredential(profileId: string, adapterId: string, generation: unknown) {
  const next = normalizedGeneration(generation);
  const generationKeyName = `${LOCAL_GENERATION_PREFIX}${profileId}:${adapterId}`;
  const rawCurrent = Number(localStorage.getItem(generationKeyName));
  const current = Number.isSafeInteger(rawCurrent) && rawCurrent >= 0 ? rawCurrent : 0;
  if (current > next) return false;
  localStorage.setItem(generationKeyName, String(next));
  localStorage.setItem(`${LOCAL_MARKER_PREFIX}${profileId}:${adapterId}`, String(next));
  return true;
}

export function retainedGarminGeneration(profile: string) {
  try {
    const version = normalizedGeneration(Number(localStorage.getItem(`${LOCAL_GENERATION_PREFIX}${profile}:garmin`)));
    if (version && localStorage.getItem(`${LOCAL_MARKER_PREFIX}${profile}:garmin`) === `retained:${version}`) return version;
  } catch { /* No readable local marker. */ }
  return null;
}

export function clearLocalWearableCredential(profileId: string, adapterId: string, generation: unknown, retained = false) {
  const next = normalizedGeneration(generation);
  const generationKeyName = `${LOCAL_GENERATION_PREFIX}${profileId}:${adapterId}`;
  const rawCurrent = Number(localStorage.getItem(generationKeyName));
  const current = Number.isSafeInteger(rawCurrent) && rawCurrent >= 0 ? rawCurrent : 0;
  localStorage.setItem(generationKeyName, String(Math.max(current, next)));
  const marker = `${LOCAL_MARKER_PREFIX}${profileId}:${adapterId}`;
  if (adapterId === 'garmin' && retained) localStorage.setItem(marker, `retained:${next}`);
  else localStorage.removeItem(marker);
}

function staleCredentialWriteError() {
  const error: Error & { code?: string } = new Error('Connection was removed while credentials were being refreshed.');
  error.code = 'disconnected';
  return error;
}

async function withVaultLock<T>(profileId: string, callback: () => T | PromiseLike<T>) {
  const locks = globalThis.navigator?.locks;
  if (locks && typeof locks.request === 'function') {
    return locks.request(`getbased-wearable-credential-vault:${profileId}`, { mode: 'exclusive' }, callback);
  }
  return callback();
}

export async function saveWearableCredentials(profileId: string, adapterId: string, credentials: CredentialInput) {
  if (adapterId === 'garmin') throw new Error('Use generation-bound Garmin credentials.');
  if (!profileId || !adapterId) throw new Error('Credential vault requires a profile and adapter.');
  if (!credentials?.accessToken && !credentials?.refreshToken) {
    throw new Error('Credential vault requires an access or refresh token.');
  }
  return withVaultLock(profileId, async () => {
    const encrypted = await encryptWearableDeviceLocalValue(profileId, {
      accessToken: credentials.accessToken || null,
      refreshToken: credentials.refreshToken || null,
    });
    const expectedGeneration = Number.isSafeInteger(credentials.credentialGeneration)
      ? credentials.credentialGeneration as number
      : null;
    const result = await setMetaVersioned(profileId, recordKey(adapterId), {
      ...encrypted,
    }, generationKey(adapterId), expectedGeneration);
    if (!result.saved) throw staleCredentialWriteError();
    return result.version;
  });
}

export async function loadWearableCredentials(profileId: string, adapterId: string) {
  if (adapterId === 'garmin') return null;
  if (!profileId || !adapterId) return null;
  const snapshot = await getMetaVersioned<DeviceLocalEnvelope>(profileId, recordKey(adapterId), generationKey(adapterId));
  const parsed = await decryptWearableDeviceLocalValue(profileId, snapshot.value);
  if (!parsed) return null;
  return {
    accessToken: typeof parsed.accessToken === 'string' ? parsed.accessToken : null,
    refreshToken: typeof parsed.refreshToken === 'string' ? parsed.refreshToken : null,
    credentialGeneration: snapshot.version,
  };
}

export const garminBindingKey = 'garmin-binding:v1';
export const garminPendingKey = 'garmin-pending:v1';
export const garminCompletionKey = 'garmin-completion:v1';
export const garminSyncKeys = [garminPendingKey, garminCompletionKey, 'last-sync:garmin'];

export async function readGarminVault(profile: string) {
  const key = generationKey('garmin');
  const [record, binding] = await Promise.all([getMetaVersioned<DeviceLocalEnvelope>(profile, recordKey('garmin'), key),
    getMetaVersioned<DeviceLocalEnvelope>(profile, garminBindingKey, key)]);
  if (record.version !== binding.version) throw staleCredentialWriteError();
  const [data, identity] = await Promise.all([decryptWearableDeviceLocalValue(profile, record.value),
    decryptWearableDeviceLocalValue(profile, binding.value)]);
  const accountId = isGarminProfileId(identity?.accountId) ? identity.accountId : null;
  if ((binding.value || record.value) && !accountId) throw new Error('Garmin binding unavailable.');
  const token = data && data.accountId === accountId && data.generation === record.version && isGarminToken(data.accessToken)
    && typeof data.expiresAt === 'number' && Number.isSafeInteger(data.expiresAt) && data.expiresAt <= 8.64e15
    ? { accessToken: data.accessToken, expiresAt: data.expiresAt } : null;
  return { token, accountId, version: record.version };
}

export async function replaceGarminVault(profile: string, expected: number, accountId: number | null, token: GarminToken | null,
  check: () => void, restore: Record<string, unknown> = {}) {
  const writes = { ...restore };
  if (accountId !== null) {
    if (!isGarminProfileId(accountId)) throw new Error('Invalid Garmin binding.');
    writes[garminBindingKey] = await encryptWearableDeviceLocalValue(profile, { accountId });
    check();
  }
  if (token) {
    if (!accountId || !isGarminToken(token.accessToken) || !Number.isSafeInteger(token.expiresAt)
        || token.expiresAt <= Date.now() || token.expiresAt > 8.64e15) throw new Error('Invalid Garmin credentials.');
    writes[recordKey('garmin')] = await encryptWearableDeviceLocalValue(profile, {
      accountId, generation: expected + 1, accessToken: token.accessToken, expiresAt: token.expiresAt,
    });
  }
  check();
  const result = await updateMetaVersioned(profile, generationKey('garmin'), expected, writes,
    [recordKey('garmin'), garminBindingKey, ...garminSyncKeys], true, () => {
      try { check(); return true; } catch { return false; }
    });
  if (!result.saved) { check(); throw staleCredentialWriteError(); }
  return result.version;
}

export async function deleteWearableCredentials(profileId: string, adapterId: string, options: WearableDeleteOptions = {}): Promise<number | void> {
  if (!profileId || !adapterId) return;
  return withVaultLock(profileId, () => bumpMetaVersionAndDelete(
    profileId,
    recordKey(adapterId),
    generationKey(adapterId),
    options,
  ));
}

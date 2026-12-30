import type { OAuthError } from './wearable-oauth-types.js';
import { adapterById } from './wearable-adapters.js';
import { saveImportedData } from './data.js';
import { summarizeWearableConnections } from './wearables-connection-summaries.js';
import type { WearableProfileMutation, WearableConnection } from './wearable-persistence-types.js';
import { state } from './state.js';
import {
  clearLocalWearableCredential, deleteWearableCredentials, hasLocalWearableCredential, loadWearableCredentials,
  markLocalWearableCredential, saveWearableCredentials, usesWearableCredentialVault, wearableCredentialDisconnectedError,
} from './wearables-credential-vault.js';
import { getActiveProfileId } from './profile.js';

// importedData.wearableConnections read/write
const credentialCache = new Map<string, Parameters<typeof saveWearableCredentials>[2]>();

function credentialCacheKey(profileId: string, adapterId: string) {
  return `${profileId}:${adapterId}`;
}

const usesCredentialVault = usesWearableCredentialVault;

export function connectionHasCredentials(adapterId: string, connection: WearableConnection | null | undefined, profileId = getActiveProfileId()): connection is WearableConnection {
  if (adapterId !== 'garmin' && (connection?.accessToken || connection?.refreshToken)) return true;
  return usesCredentialVault(adapterId)
    ? Boolean(connection?.hasStoredCredentials && hasLocalWearableCredential(
      profileId,
      adapterId,
      connection?.credentialGeneration,
      credentialCache.has(credentialCacheKey(profileId, adapterId)),
    ))
    : Boolean(connection?.accessToken);
}

export function metadataOnlyConnection(adapterId: string, connection: WearableConnection) {
  if (!usesCredentialVault(adapterId)) return connection;
  const { accessToken, refreshToken, ...metadata } = connection;
  return {
    ...metadata,
    hasStoredCredentials: Boolean(metadata.hasStoredCredentials || accessToken || refreshToken),
  };
}

export function getConnections(importedData: WearableProfileMutation | null | undefined = state.importedData) {
  if (!importedData) return {};
  if (!importedData.wearableConnections) importedData.wearableConnections = {};
  return importedData.wearableConnections;
}

export function getConnection(adapterId: string) {
  return getConnections()[adapterId] || null;
}

export function listConnectedSources() { return listConnectedSourcesFor(state.importedData, getActiveProfileId()); }

export function listConnectedSourcesFor(importedData: WearableProfileMutation | null | undefined, profileId: string) {
  return summarizeWearableConnections(getConnections(importedData), (id, connection) =>
    !usesCredentialVault(id) || connectionHasCredentials(id, connection, profileId));
}

export function saveConnection(adapterId: string, conn: WearableConnection) {
  const map = getConnections();
  map[adapterId] = metadataOnlyConnection(adapterId, conn);
  saveImportedData();
}

export async function saveConnectionWithCredentials(adapterId: string, connection: WearableConnection, profileId = getActiveProfileId()) {
  if (!usesCredentialVault(adapterId)) {
    saveConnection(adapterId, connection);
    return;
  }
  if (profileId !== getActiveProfileId()) {
    throw new Error('Profile changed while credentials were being refreshed.');
  }
  const credentials = {
    accessToken: connection.accessToken || null,
    refreshToken: connection.refreshToken || null,
    credentialGeneration: Number.isSafeInteger(connection.credentialGeneration)
      ? connection.credentialGeneration
      : null,
  };
  if (credentials.accessToken || credentials.refreshToken) {
    const generation = await saveWearableCredentials(profileId, adapterId, credentials);
    connection = { ...connection, credentialGeneration: generation };
    credentials.credentialGeneration = generation;
    try {
      if (!markLocalWearableCredential(profileId, adapterId, generation)) throw wearableCredentialDisconnectedError(adapterById(adapterId)?.displayName || adapterId);
    } catch (error) {
      await deleteWearableCredentials(profileId, adapterId).catch(() => {});
      throw error;
    }
    credentialCache.set(credentialCacheKey(profileId, adapterId), credentials);
  }
  if (profileId !== getActiveProfileId()) {
    throw new Error('Profile changed while credentials were being refreshed.');
  }
  saveConnection(adapterId, connection);
}

export async function hydratedConnection(adapterId: string) {
  const connection = getConnection(adapterId);
  if (!connection || !usesCredentialVault(adapterId)) return connection;
  const profileId = getActiveProfileId();
  const key = credentialCacheKey(profileId, adapterId);
  if (connection.accessToken || connection.refreshToken) {
    await saveConnectionWithCredentials(adapterId, connection, profileId);
    return { ...getConnection(adapterId), ...credentialCache.get(key) };
  }
  const credentials = await loadWearableCredentials(profileId, adapterId);
  if (credentials) credentialCache.set(key, credentials);
  else credentialCache.delete(key);
  if (!credentials && connection?.hasStoredCredentials) {
    try { clearLocalWearableCredential(profileId, adapterId, connection.credentialGeneration); } catch {}
    const displayName = adapterById(adapterId)?.displayName || adapterId;
    const error: OAuthError = new Error(`${displayName} must be connected separately on this device.`);
    error.code = 'needs-device-connect';
    throw error;
  }
  return credentials ? { ...connection, ...credentials } : connection;
}

export function latestHydratedConnection(adapterId: string, fallback: WearableConnection, profileId = getActiveProfileId()) {
  if (profileId !== getActiveProfileId()) return fallback;
  const metadata = getConnection(adapterId);
  if (usesCredentialVault(adapterId) && (!metadata || !connectionHasCredentials(adapterId, metadata, profileId))) throw wearableCredentialDisconnectedError(adapterById(adapterId)?.displayName || adapterId);
  if (!metadata || !usesCredentialVault(adapterId)) return metadata || fallback;
  const credentials = credentialCache.get(credentialCacheKey(profileId, adapterId));
  return credentials ? { ...metadata, ...credentials } : fallback;
}

export function removeConnection(adapterId: string) {
  const map = getConnections();
  delete map[adapterId];
  saveImportedData();
}

export function clearCachedCredential(profileId: string, adapterId: string) {
  credentialCache.delete(credentialCacheKey(profileId, adapterId));
}

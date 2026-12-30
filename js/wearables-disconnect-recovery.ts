import type { WearableProfileMutation } from './wearable-persistence-types.js';

// Durable profile-side completion for wearable disconnects.

import { saveImportedDataForProfile } from './data.js';
import { getActiveProfileId, isActiveProfileDataOwner } from './profile.js';
import { deleteImportedArrayItems } from './data-merge.js';
import { deleteMeta, getMeta } from './wearables-store.js';

const PENDING_DISCONNECT_PREFIX = 'pending-profile-disconnect:v1:';

export function pendingWearableDisconnectMetaKey(adapterId: string) {
  return `${PENDING_DISCONNECT_PREFIX}${adapterId}`;
}

export function applyWearableDisconnectToProfile(importedData: WearableProfileMutation | null | undefined, adapterId: string, { deleteData = true } = {}) {
  if (!importedData || typeof importedData !== 'object') return false;
  if (!importedData.wearableConnections || typeof importedData.wearableConnections !== 'object') {
    importedData.wearableConnections = {};
  }
  delete importedData.wearableConnections[adapterId];
  if (!deleteData) return true;

  if (adapterId === 'google_health' || adapterId === 'whoop' || adapterId === 'garmin') {
    deleteImportedArrayItems(
      importedData, 'changeHistory',
      event => event?.type === 'wearable' && event?.source === adapterId,
      { forceTombstones: true },
    );
  }
  const summary = importedData.wearableSummary;
  if (summary && typeof summary === 'object') {
    if (summary.sources?.[adapterId]) delete summary.sources[adapterId];
    for (const [metricId, metric] of Object.entries(summary.metrics || {})) {
      if (metric?.primarySource === adapterId) delete summary.metrics![metricId];
    }
    if (Object.keys(importedData.wearableConnections).length === 0) delete importedData.wearableSummary;
  }
  for (const [metricId, source] of Object.entries(importedData.wearablePrimaryOverride || {})) {
    if (source === adapterId) delete importedData.wearablePrimaryOverride![metricId];
  }
  return true;
}

export async function clearPendingWearableDisconnect(profileId: string, adapterId: string) {
  try {
    await deleteMeta(profileId, pendingWearableDisconnectMetaKey(adapterId));
    return true;
  } catch {
    // Leaving the journal is safe: recovery is idempotent and retries later.
    return false;
  }
}

export async function recoverPendingWearableDisconnect(profileId: string, importedData: WearableProfileMutation | null | undefined) {
  if (!profileId || !importedData || typeof importedData !== 'object') return false;
  let recovered = false;
  for (const id of ['google_health', 'garmin']) {
    const run = () => recoverWearableJournal(profileId, importedData, id);
    const done = await (id === 'garmin' && typeof globalThis.navigator?.locks?.request === 'function'
      ? navigator.locks.request(`getbased:garmin:lifecycle:${profileId}`, run) : run()).catch(() => false);
    if (done) recovered = true;
  }
  return recovered;
}

export async function recoverWearableJournal(profileId: string, importedData: WearableProfileMutation, adapterId: string) {
  const current = () => adapterId !== 'garmin' || (getActiveProfileId() === profileId && isActiveProfileDataOwner(profileId, importedData));
  if (!current()) return false;
  const pending = (await getMeta(profileId, pendingWearableDisconnectMetaKey(adapterId)).catch(() => null) as { adapterId?: unknown; deleteData?: unknown } | null);
  if (!pending || pending.adapterId !== adapterId || !current()) return false;
  applyWearableDisconnectToProfile(importedData, adapterId, {
    deleteData: pending.deleteData !== false,
  });
  const persisted = adapterId === 'garmin' ? await saveImportedDataForProfile(profileId, importedData, { canCommit: current, canAdopt: current })
    : await saveImportedDataForProfile(profileId, importedData);
  if (persisted === false) return false;
  return clearPendingWearableDisconnect(profileId, adapterId);
}

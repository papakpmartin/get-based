import type { WearableConnection } from './wearable-persistence-types.js';
import type { GarminRange } from './wearables-garmin.js';
import type { GarminAttempt } from './wearables-garmin-auth.js';
import { isGarminDay } from '../shared/garmin-contract.js';
import { getErrorCode } from './caught-error.js';
import { saveImportedDataForProfile } from './data.js';
import { isWearableAdapterAvailable } from './wearable-adapters.js';
import { upsertDailyBatch, updateMetaVersioned, getMeta, countSource } from './wearables-store.js';
import { clearLocalWearableCredential, hasLocalWearableCredential, markLocalWearableCredential,
  wearableCredentialGenerationKey, garminCompletionKey, garminPendingKey, garminSyncKeys,
  readGarminVault, replaceGarminVault } from './wearables-credential-vault.js';
import { pendingWearableDisconnectMetaKey, recoverWearableJournal } from './wearables-disconnect-recovery.js';
import { connectionHasCredentials, getConnection, getConnections, listConnectedSources,
  metadataOnlyConnection } from './wearables-connection-state.js';
import { showNotification } from './utils.js';
import { state } from './state.js';
import { syncWearableSummary } from './wearables-summary.js';
import { getActiveProfileId, isActiveProfileDataOwner } from './profile.js';

export function ownsGarminProfile(profile: string, data: unknown) {
  return profile === getActiveProfileId() && isActiveProfileDataOwner(profile, data);
}

const BACKFILL_DAYS = 90;

// Credentials flows have no OAuth redirect or reload state. The handle is also the prompt's abort signal.
interface CredentialsHandle { readonly signal: AbortSignal }
interface GarminOwner {
  profile: string;
  data: typeof state.importedData;
  prior: WearableConnection | null;
  priorGeneration: unknown;
  generation: number;
  attempt: GarminAttempt;
  saving: boolean;
}
const attempts = new Map<string, GarminOwner>();
const starting = new Map<string, symbol>();
const ranges = new Map<string, AbortController>();
function garminChannel(profile: string) {
  try { return new BroadcastChannel(`getbased:garmin:${profile}`); }
  catch { return null; } // Durable generation checks also fence browsers without broadcasting.
}
export function invalidateGarmin(profile: string, keep?: GarminAttempt) {
  starting.delete(profile);
  const attempt = attempts.get(profile)?.attempt;
  if (attempt !== keep) attempt?.cancel();
  ranges.get(profile)?.abort();
  const channel = garminChannel(profile);
  channel?.postMessage('invalidate');
  channel?.close();
}

export async function beginConnectCredentials(adapterId = 'garmin', current: () => boolean = () => true): Promise<CredentialsHandle> {
  const profile = getActiveProfileId(), data = state.importedData;
  if (!ownsGarminProfile(profile, data)) throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
  const id = Symbol();
  starting.set(profile, id);
  attempts.get(profile)?.attempt.cancel();
  const [{ GarminAttempt, garminLifecycle }, { GarminError }] = await Promise.all([
    import('./wearables-garmin-auth.js'), import('./wearables-garmin.js'),
  ]);
  if (starting.get(profile) !== id) throw new GarminError('cancelled');
  starting.delete(profile);
  if (!profile || !data || !ownsGarminProfile(profile, data) || !current()) throw new GarminError('cancelled');
  if (adapterId !== 'garmin' || !isWearableAdapterAvailable(adapterId)) throw new GarminError('deployment-unavailable');
  const attempt = new GarminAttempt(() => ownsGarminProfile(profile, data)
    && attempts.get(profile)?.attempt === attempt && current());
  const owner: GarminOwner = { profile, data, prior: null, priorGeneration: null, generation: 0, attempt, saving: false };
  attempts.set(profile, owner);
  const channel = garminChannel(profile);
  if (channel) channel.onmessage = () => attempt.cancel();
  attempt.signal.addEventListener('abort', () => {
    channel?.close();
    if (attempts.get(profile) === owner) attempts.delete(profile);
  }, { once: true });
  try {
    await garminLifecycle(profile, async () => {
      attempt.check();
      const journal = await getMeta(profile, pendingWearableDisconnectMetaKey('garmin'));
      attempt.check();
      if (journal && !await recoverWearableJournal(profile, data, 'garmin')) throw new GarminError('storage-failure');
      attempt.check();
      owner.prior = getConnection('garmin');
      owner.priorGeneration = owner.prior?.credentialGeneration;
      owner.generation = (await readGarminVault(profile)).version;
      attempt.check();
    });
    attempt.check();
    return { signal: attempt.signal };
  } catch (error) {
    attempt.cancel();
    throw error instanceof GarminError ? error : new GarminError('storage-failure');
  }
}

function credentialsOwner(handle: CredentialsHandle) {
  const owner = [...attempts.values()].find(o => o.attempt.signal === handle?.signal);
  if (!owner) throw Object.assign(new Error('Cancelled'), { code: 'cancelled' });
  owner.attempt.check();
  return owner;
}
export async function completeConnectCredentials(handle: CredentialsHandle, email: string, password: string) {
  return credentialsOwner(handle).attempt.login(email, password);
}
export async function completeCredentialsMfa(handle: CredentialsHandle, code: string) {
  return credentialsOwner(handle).attempt.mfa(code);
}
export function cancelCredentialsConnect(handle: CredentialsHandle) {
  for (const { attempt } of attempts.values()) if (attempt.signal === handle.signal) attempt.cancel();
}

export async function finalizeCredentialsConnect(handle: CredentialsHandle) {
  const owner = credentialsOwner(handle);
  const { profile, data, attempt, generation, prior } = owner;
  const [{ garminLifecycle }, { fetchGarminPersonalInfo, GarminError }] = await Promise.all([
    import('./wearables-garmin-auth.js'), import('./wearables-garmin.js'),
  ]);
  if (owner.saving) throw new GarminError('in-progress');
  owner.saving = true;
  const check = () => {
    attempt.check();
    if (getConnection('garmin') !== prior || prior?.credentialGeneration !== owner.priorGeneration) throw new GarminError('disconnected');
  };
  try {
    check();
    const info = await fetchGarminPersonalInfo({ signal: attempt.signal, retries: 3, check,
      token: async rejected => { if (rejected) throw new GarminError('unauthorized'); return attempt.authorized().accessToken; } });
    check();
    const version = await garminLifecycle(profile, async () => {
      check();
      const old = await readGarminVault(profile);
      check();
      if (old.version !== generation) throw new GarminError('disconnected');
      if (old.accountId !== null && old.accountId !== info.profileId) throw new GarminError('account-mismatch');
      if (!old.accountId && await countSource(profile, 'garmin')) throw new GarminError('account-mismatch');
      check();
      const metadata = await garminMetadata(profile);
      check();
      const next = await replaceGarminVault(profile, generation, info.profileId, attempt.authorized(), check);
      const staged = { connectedAt: new Date().toISOString(), lastSyncAt: 0, credentialGeneration: next, hasStoredCredentials: true };
      let saved = false;
      try {
        check();
        getConnections(data).garmin = staged;
        saved = await saveImportedDataForProfile(profile, data, { canAdopt: live => ownsGarminProfile(profile, live), canCommit: () => {
          try { attempt.check(); return getConnection('garmin')?.credentialGeneration === next; }
          catch { return false; }
        } });
        attempt.check();
        if (!saved || getConnection('garmin')?.credentialGeneration !== next || !markLocalWearableCredential(profile, 'garmin', next)) {
          throw new GarminError('storage-failure');
        }
        return next;
      } catch (error) {
        // Re-encrypt the previous snapshot at a newer fence. Never delete a newer login.
        const rollback = getConnections(data);
        const stagedHere = rollback.garmin?.credentialGeneration === next;
        if (stagedHere) {
          if (prior) rollback.garmin = prior;
          else delete rollback.garmin;
        }
        const restore: Record<string, unknown> = {};
        const token = prior && owner.priorGeneration === generation && old.token && old.token.expiresAt > Date.now() ? old.token : null;
        if (token) metadata.forEach((value, i) => {
          if (value) restore[garminSyncKeys[i]!] = { ...value, generation: next + 1 };
        });
        let fence = next;
        try {
          fence = await replaceGarminVault(profile, next, old.accountId, token, () => {}, restore);
          const restored = prior && token ? metadataOnlyConnection('garmin', { ...prior, credentialGeneration: fence }) : null;
          // Only compensate a published entry. A usable prior token also needs its
          // new fence recorded, even if the staged save failed before publication.
          const expected = saved ? staged : prior;
          if (expected && (saved || restored)) {
            const baseData = structuredClone(data)!;
            getConnections(baseData).garmin = expected;
            const mutation = structuredClone(baseData);
            if (restored) getConnections(mutation).garmin = restored;
            else delete getConnections(mutation).garmin;
            if (!await saveImportedDataForProfile(profile, mutation, { baseData,
              canAdopt: live => ownsGarminProfile(profile, live),
              expectedProfileMapEntries: [{ key: 'wearableConnections', id: 'garmin', value: expected }],
            })) throw new GarminError('storage-failure');
          }
          if (restored) {
            if (!markLocalWearableCredential(profile, 'garmin', fence)) throw new GarminError('storage-failure');
            if (rollback.garmin === prior) rollback.garmin = restored;
          } else clearLocalWearableCredential(profile, 'garmin', fence, !!old.accountId);
        } catch {
          const cleared = await replaceGarminVault(profile, fence, old.accountId, null, () => {});
          try { clearLocalWearableCredential(profile, 'garmin', cleared, !!old.accountId); } catch { /* durable fence wins */ }
        }
        throw error;
      }
    });
    attempt.check();
    invalidateGarmin(profile, attempt);
    const current = () => ownsGarminProfile(profile, data)
      && getConnection('garmin')?.credentialGeneration === version && hasLocalWearableCredential(profile, 'garmin', version);
    if (!current()) throw new GarminError('disconnected');
    showNotification?.('Connected to Garmin Connect — importing 90 days in the background.', 'info', 4000);
    const history = runGarmin(BACKFILL_DAYS, true).catch(error => { if (current()) notifyGarminFailure(error); return null; });
    return { generation: version, history };
  } catch (error) {
    throw error instanceof GarminError ? error : new GarminError('storage-failure');
  } finally { attempt.cancel(); }
}

export function notifyGarminFailure(error: unknown) {
  const code = getErrorCode(error);
  if (code === 'cancelled' || code === 'disconnected') return;
  const { resumeDate, retryAt } = (error ?? {}) as { resumeDate?: string; retryAt?: number };
  const message = code === 'needs-reauth' ? 'Reconnect Garmin Connect in Settings → Wearables.'
    : `Garmin sync incomplete${resumeDate ? ` from ${resumeDate}` : ''}${retryAt ? `. Retry after ${new Date(retryAt).toLocaleString()}` : ''}.`;
  showNotification?.(message, 'error', 5000);
}

// Backfill / incremental sync

interface Coverage { generation: number; startDate: string; endDate: string; rows: number }
interface Pending extends Coverage { nextDate: string; coveredTail?: { startDate: string; rows: number } }
interface Completed extends Coverage { at: number; daysChecked: number }
export function garminMetadata(profile: string) {
  return Promise.all([getMeta<Pending>(profile, garminPendingKey), getMeta<Completed>(profile, garminCompletionKey),
    getMeta<Completed>(profile, 'last-sync:garmin')]);
}

interface GarminSyncResult {
  startDate: string; endDate: string; rows: number; daysChecked: number;
  skipped?: never; reason?: never;
}
export async function runGarmin(days?: number, initialLogin = false): Promise<GarminSyncResult> {
  const profile = getActiveProfileId(), data = state.importedData;
  const conn = ownsGarminProfile(profile, data) && data ? data.wearableConnections?.garmin : null;
  const generation = conn?.credentialGeneration;
  const [{ garminLifecycle, withFreshGarminToken }, { GarminError, fetchGarminDailyRange, garminToday, garminDays, shiftGarminDay }] = await Promise.all([
    import('./wearables-garmin-auth.js'), import('./wearables-garmin.js'),
  ]);
  if (!isWearableAdapterAvailable('garmin')) throw new GarminError('deployment-unavailable');
  if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 90)) throw new GarminError('invalid-input');
  if (!conn || typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) throw new GarminError('disconnected');
  const controller = new AbortController();
  const { signal } = controller;
  const versionKey = wearableCredentialGenerationKey('garmin');
  const current = () => !signal.aborted && ownsGarminProfile(profile, data)
    && getConnection('garmin')?.credentialGeneration === generation && connectionHasCredentials('garmin', getConnection('garmin'), profile);
  function check() {
    if (!current()) throw new GarminError('disconnected');
    if (getConnection('garmin')?.needsReauth) throw new GarminError('needs-reauth');
    if (!isWearableAdapterAvailable('garmin')) throw new GarminError('deployment-unavailable');
  }
  check();
  const save = async () => {
    if (!await saveImportedDataForProfile(profile, data, { canCommit: current, canAdopt: current })) throw new GarminError('storage-failure');
  };
  const guard = async () => {
    check();
    if (await getMeta(profile, versionKey) !== generation) throw new GarminError('disconnected');
    check();
  };
  const write = async (writes: Record<string, unknown>, deletes: string[] = []) => {
    check();
    if (!(await updateMetaVersioned(profile, versionKey, generation, writes, deletes, false, current)).saved) throw new GarminError('disconnected');
    check();
  };
  const finish = async (done: Completed) => {
    await guard();
    const live = getConnection('garmin')!;
    const previous = live.lastSyncAt;
    live.lastSyncAt = done.at;
    try { await save(); } catch (error) { live.lastSyncAt = previous; throw error; }
    check();
    const summary = await syncWearableSummary(profile, listConnectedSources(), { force: true, strict: { current, save } });
    check();
    if (!summary.wrote) throw new GarminError('storage-failure');
    await write({}, [garminCompletionKey]);
  };
  let resumeDate: string | undefined;
  try {
    // A replacement login waits for the cancelled generation to release its range lock.
    return await navigator.locks.request(`getbased:garmin:range:${profile}`, { ifAvailable: !initialLogin }, async lock => {
      if (!lock) throw new GarminError('in-progress');
      check();
      ranges.set(profile, controller);
      const channel = garminChannel(profile);
      if (channel) channel.onmessage = () => controller.abort();
      try {
        const [pending, completion, cursor] = await garminMetadata(profile);
        check();
        const today = garminToday();
        for (const entry of [pending, completion, cursor]) {
          if (!entry) continue;
          if (entry.generation !== generation) throw new GarminError('disconnected');
          const span = garminDays(entry.startDate, entry.endDate);
          if (!Number.isInteger(entry.rows) || entry.rows < 0 || entry.rows > span) throw new GarminError('storage-failure');
          if (entry !== pending && (!('at' in entry) || !Number.isSafeInteger(entry.at) || entry.at <= 0
              || entry.daysChecked !== span)) throw new GarminError('storage-failure');
        }
        const requested = days ? shiftGarminDay(today, 1 - days) : undefined;
        const missingPrefix = (covered: Coverage): Pending | null => requested && requested < covered.startDate
          ? { generation, startDate: requested, nextDate: requested, endDate: today, rows: 0,
            coveredTail: { startDate: covered.startDate, rows: covered.rows } } : null;
        const unresolvedCompletion = completion && completion.rows !== completion.daysChecked;
        let coverageWindow = pending;
        if (unresolvedCompletion && !coverageWindow) {
          coverageWindow = { generation, startDate: completion.startDate, endDate: completion.endDate, nextDate: completion.startDate, rows: 0 };
        } else if (completion && !unresolvedCompletion) {
          await garminLifecycle(profile, () => finish(completion));
          check();
          if (completion.endDate === today) {
            coverageWindow = missingPrefix(completion);
            if (!coverageWindow) return completion;
          }
        }
        const overlap = shiftGarminDay(today, -6);
        let start = coverageWindow?.startDate ?? (days || !cursor || cursor.rows !== cursor.daysChecked ? shiftGarminDay(today, 1 - (days ?? BACKFILL_DAYS))
          : cursor.endDate < overlap ? cursor.endDate : overlap);
        const firstWindowStart = start;
        const initial = requested && requested < start ? requested : start;
        let total = 0, retries = 3;
        const vault = await readGarminVault(profile);
        check();
        if (vault.version !== generation) throw new GarminError('disconnected');
        const tokenOwner = { profile, generation, check, latest: async () => {
          const latest = await readGarminVault(profile);
          check();
          if (latest.accountId !== vault.accountId) throw new GarminError('account-mismatch');
          return latest;
        }, reconnect: async () => {
          await guard();
          getConnection('garmin')!.needsReauth = true;
          await save();
        } };
        for (;;) {
          const limit = shiftGarminDay(start, 89);
          const end = coverageWindow?.endDate ?? (limit < today ? limit : today);
          let progress: Pending = coverageWindow ?? { generation, startDate: start, endDate: end, nextDate: start, rows: 0 };
          const tail = progress.coveredTail;
          if (tail && (!isGarminDay(tail.startDate) || tail.startDate <= start || tail.startDate > end
              || !Number.isInteger(tail.rows) || tail.rows !== garminDays(tail.startDate, end))) throw new GarminError('storage-failure');
          const fetchEnd = tail ? shiftGarminDay(tail.startDate, -1) : end;
          if (!isGarminDay(progress.nextDate) || progress.nextDate < start || progress.nextDate > fetchEnd
              || progress.rows >= garminDays(start, progress.nextDate)
              || (garminDays(start, progress.nextDate) - 1) % 7 !== 0) throw new GarminError('storage-failure');
          // Older pending markers counted bodyless days. Re-read their window
          // because the stored count cannot identify which dates were unresolved.
          if (progress.rows !== garminDays(start, progress.nextDate) - 1) progress = { ...progress, nextDate: start, rows: 0 };
          resumeDate = progress.nextDate;
          await write({ [garminPendingKey]: progress }, unresolvedCompletion ? [garminCompletionKey] : []);
          const context: GarminRange = {
            signal, retries, check, accountId: vault.accountId ?? 0,
            token: (rejected, terminal) => withFreshGarminToken(tokenOwner, rejected, terminal),
            commit: (rows, last) => garminLifecycle(profile, async () => {
              await guard();
              if (!await upsertDailyBatch(profile, rows, { versionKey, expectedVersion: generation, canCommit: current })) {
                check();
                throw new GarminError('storage-failure');
              }
              check();
              const count = progress.rows + rows.length;
              if (last !== fetchEnd) {
                const next = { ...progress, nextDate: shiftGarminDay(last, 1), rows: count };
                await write({ [garminPendingKey]: next });
                progress = next;
                resumeDate = next.nextDate;
                return;
              }
              const rowsChecked = count + (tail?.rows ?? 0);
              if (end === today) {
                const done = { generation, startDate: start, endDate: end, rows: rowsChecked, at: Date.now(), daysChecked: garminDays(start, end) };
                coverageWindow = requested && requested < start
                  ? missingPrefix({ generation, startDate: firstWindowStart, endDate: today, rows: total + rowsChecked }) : null;
                if (coverageWindow) {
                  await write({ [garminPendingKey]: coverageWindow });
                  total = 0; // The tail now accounts for all rows committed in this pass.
                  return;
                }
                await write({ 'last-sync:garmin': done, [garminCompletionKey]: done }, [garminPendingKey]);
                await finish(done);
              } else {
                const nextDate = shiftGarminDay(end, 1), cap = shiftGarminDay(nextDate, 89);
                coverageWindow = { generation, startDate: nextDate, nextDate, endDate: cap < today ? cap : today, rows: 0 };
                await write({ [garminPendingKey]: coverageWindow });
              }
              total += rowsChecked;
            }),
          };
          await fetchGarminDailyRange(context, progress.nextDate, fetchEnd);
          check();
          retries = context.retries;
          if (!coverageWindow) break;
          start = coverageWindow.startDate;
        }
        return { startDate: initial, endDate: today, rows: total, daysChecked: (Date.parse(today) - Date.parse(initial)) / 86400000 + 1 };
      } finally {
        channel?.close();
        ranges.delete(profile);
      }
    });
  } catch (error) {
    const failure = error instanceof GarminError ? error : new GarminError('storage-failure');
    if (resumeDate) failure.resumeDate = resumeDate;
    throw failure;
  }
}

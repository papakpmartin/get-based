// @vitest-environment jsdom
import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { applyGarminConfigured } from '../js/wearable-adapters.js';
import { GarminAttempt } from '../js/wearables-garmin-auth.js';
import { GarminError } from '../js/wearables-garmin.js';
import { buildWearablesSettingsSnapshot } from '../js/wearables-settings-view.js';
import { disposeWearablesSettings, getWearablesSettingsView } from '../js/wearables-settings-component.js';
import { hydrateWearablesSettingsPanel, wearableSettingsActionHandlers as actions } from '../js/wearables-settings-panel.js';

const ports = vi.hoisted(() => ({ profile: 'a', loaded: 'a', generation: 2, connected: false, reauth: false, config: vi.fn(), confirm: vi.fn(),
  post: vi.fn(), bodies: [] as unknown[], finalize: vi.fn(), oauth: vi.fn(), notify: vi.fn(), sync: vi.fn(), disconnect: vi.fn() }));
vi.mock('../shared/garmin-contract.js', async original => ({
  ...await original<typeof import('../shared/garmin-contract.js')>(), GARMIN_CONTRACT_VERSION: 'summary-v1',
}));
vi.mock('../js/wearables-garmin.js', async original => ({
  ...await original<typeof import('../js/wearables-garmin.js')>(),
  garminPost: async (payload: () => Promise<unknown>) => {
    ports.bodies.push(await payload());
    return ports.post();
  },
}));
vi.mock('../js/state.js', () => ({ state: { importedData: {} } }));
vi.mock('../js/profile.js', () => ({ getActiveProfileId: () => ports.profile, isActiveProfileDataOwner: (id: string) => id === ports.loaded }));
vi.mock('../js/utils.js', () => ({ showConfirmDialog: ports.confirm, showNotification: ports.notify }));
vi.mock('../js/wearables-settings-runtime.js', () => ({ confirmWearableSettingsAction: ports.confirm, navigateWearablesDashboard: vi.fn() }));
vi.mock('../js/wearables-store.js', () => ({ getDailyRange: async () => [] }));
vi.mock('../js/wearables-summary.js', () => ({}));
vi.mock('../js/wearables-manual.js', () => ({}));
let attempt: GarminAttempt;
vi.mock('../js/wearables-connect.js', () => ({
  getConnection: (id: string) => id === 'garmin' && ports.connected ? { credentialGeneration: ports.generation, needsReauth: ports.reauth } : null,
  listConnectedSources: () => ports.connected ? { garmin: {} } : {},
  beginConnectOAuth: ports.oauth, loadWearableRuntimeConfig: ports.config, syncNow: ports.sync, disconnectWearable: ports.disconnect,
  beginConnectCredentials: (_id: string, current: () => boolean) => (attempt = new GarminAttempt(current)),
  completeConnectCredentials: (owner: GarminAttempt, email: string, password: string) => owner.login(email, password),
  completeCredentialsMfa: (owner: GarminAttempt, code: string) => owner.mfa(code),
  finalizeCredentialsConnect: ports.finalize, cancelCredentialsConnect: (owner: GarminAttempt) => owner.cancel(),
}));

const grant = { status: 200, data: { kind: 'authorized', token_type: 'Bearer', access_token: 'private-token', expires_in: 3600 } };
const challenge = 'z'.repeat(43);
const mfa = (method = 'sms') => ({ status: 202, data: { kind: 'mfa', method, challenge, expiresAt: Date.now() + 5000 } });
const row = () => document.querySelector('[data-adapter="garmin"]');
const dialog = () => document.querySelector('dialog')!;
const flush = () => vi.advanceTimersByTimeAsync(0);
const connect = () => actions.handleWearableConnect('garmin');
function submit(...values: string[]) {
  const form = dialog().querySelector('form')!;
  const inputs = [...form.querySelectorAll('input')];
  inputs.forEach((input, index) => { input.value = values[index]!; });
  for (let i = 0; i < 2; i++) expect(form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }))).toBe(false);
  expect(inputs.every(input => input.value === '')).toBe(true);
}
beforeEach(() => {
  vi.resetAllMocks(); vi.useFakeTimers({ toFake: ['Date','setTimeout','clearTimeout','setInterval','clearInterval'] });
  vi.stubGlobal('crypto', webcrypto); vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected network')));
  vi.stubGlobal('navigator', { locks: { request: vi.fn() } });
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.open = true; }, close(this: HTMLDialogElement) { this.open = false; },
  });
  ports.profile = ports.loaded = 'a'; ports.generation = 2; ports.connected = ports.reauth = false; ports.bodies = [];
  ports.confirm.mockResolvedValue(true); ports.post.mockResolvedValue(grant);
  ports.finalize.mockImplementation(async () => { ports.connected = true; return { generation: 2, history: Promise.resolve({ daysChecked: 90, rows: 0 }) }; });
  localStorage.clear(); sessionStorage.clear(); applyGarminConfigured(true);
  document.body.innerHTML = '<section id="wearables-section"></section>';
  hydrateWearablesSettingsPanel();
});
afterEach(() => {
  disposeWearablesSettings(); document.body.replaceChildren(); applyGarminConfigured(false);
  vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals();
});

it('rehydrates a late capability, keeps reauth removable and bypasses OAuth on consent denial', async () => {
  applyGarminConfigured(false); hydrateWearablesSettingsPanel(); expect(row()).toBeNull();
  ports.config.mockImplementationOnce(async () => applyGarminConfigured(true));
  document.dispatchEvent(new Event('settings:wearables-rendered')); await flush();
  expect(row()?.closest('[data-wearable-group]')?.getAttribute('data-wearable-group')).toBe('self_host');
  ports.confirm.mockResolvedValue(false);
  row()!.querySelector('button')!.click(); await flush();
  expect(ports.confirm.mock.calls[0]?.[0]).toContain(location.host);
  expect(dialog()).toBeNull(); expect(ports.oauth).not.toHaveBeenCalled(); expect(ports.post).not.toHaveBeenCalled();
  ports.connected = ports.reauth = true; hydrateWearablesSettingsPanel();
  expect([...row()!.querySelectorAll('button')].map(b => b.textContent?.trim())).toEqual(['Reconnect','Disconnect and remove data']);
  applyGarminConfigured(false); hydrateWearablesSettingsPanel(); expect(row()?.textContent).toContain('Sync paused');
  expect(row()?.querySelectorAll('button')).toHaveLength(1);
  ports.confirm.mockResolvedValue(true); await actions.handleWearableDisconnect('garmin');
  expect(ports.disconnect).toHaveBeenCalledWith('garmin', { deleteData: true, expectedProfileId: 'a', expectedGeneration: 2 });
});

it('does not mount or operate on A data under a selector already changed to B', async () => {
  ports.profile = 'b'; hydrateWearablesSettingsPanel();
  expect(getWearablesSettingsView()).toBeNull();
  await connect(); await actions.handleWearableDisconnect('garmin');
  expect(ports.confirm).not.toHaveBeenCalled(); expect(ports.disconnect).not.toHaveBeenCalled();
});

it('keeps the displayed generation when Settings refreshes during a disconnect confirmation', async () => {
  ports.connected = true; hydrateWearablesSettingsPanel();
  let confirm!: (result: boolean) => void;
  ports.confirm.mockReturnValueOnce(new Promise<boolean>(resolve => { confirm = resolve; }));
  const removal = actions.handleWearableDisconnect('garmin');
  ports.generation = 3; hydrateWearablesSettingsPanel();
  expect(getWearablesSettingsView()?.garminGeneration).toBe(3);
  confirm(true); await removal;
  expect(ports.disconnect).toHaveBeenCalledExactlyOnceWith('garmin', { deleteData: true, expectedProfileId: 'a', expectedGeneration: 2 });
});

it.each(['credentials', 'mfa'])('restores keyboard focus to Connect after cancelling %s', async stage => {
  ports.post.mockResolvedValueOnce(mfa());
  const button = row()!.querySelector('button')!;
  button.focus(); button.click(); await flush();
  expect(button.disabled).toBe(true);
  if (stage === 'mfa') {
    submit('private@example.test', 'secret'); await flush();
    dialog().querySelector<HTMLButtonElement>('button[type=button]')!.click();
  } else dialog().querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await flush(); expect(button.disabled).toBe(false); expect(document.activeElement).toBe(button);
});

it('submits once per prompt and retries only confirmed wrong codes without publishing secrets', async () => {
  const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
  const url = location.href;
  ports.post.mockResolvedValueOnce(mfa()).mockRejectedValueOnce(new GarminError('invalid-code', 422));
  const task = connect(); await flush();
  expect(document.activeElement).toBe(dialog().querySelector('[type=email]'));
  submit('private@example.test', ' private-password '); await flush();
  expect(dialog().textContent).toMatch(/sms|text message/i);
  submit('00129'); await flush(); expect(dialog().querySelector('[role=alert]')?.textContent).toContain('Incorrect');
  submit('00130'); await task;
  expect(ports.post).toHaveBeenCalledTimes(3); expect(ports.finalize).toHaveBeenCalledOnce();
  expect(ports.bodies).toEqual([
    { garmin_credentials: { email: 'private@example.test', password: ' private-password ' } },
    { garmin_mfa: { challenge, code: '00129' } }, { garmin_mfa: { challenge, code: '00130' } },
  ]);
  expect(row()?.textContent).toContain('Connected'); expect(document.body.textContent).toContain('90 days checked');
  expect(location.href).toBe(url); expect(ports.oauth).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  expect(JSON.stringify([document.body.innerHTML, buildWearablesSettingsSnapshot('a', false), localStorage, sessionStorage,
    ports.notify.mock.calls, logs.map(log => log.mock.calls)])).not.toMatch(/private-|private@|00129|00130|z{43}/);
});

it.each(['escape','disposal','switch','timeout','replacement'])('clears an active MFA prompt on %s and cancels the challenge', async reason => {
  ports.post.mockResolvedValueOnce(mfa());
  const task = connect(); await flush(); submit('private@example.test','secret'); await flush();
  const input = dialog().querySelector('input')!; input.value = '1234';
  if (reason === 'escape') input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  if (reason === 'disposal') disposeWearablesSettings();
  if (reason === 'switch') { ports.profile = 'b'; globalThis.dispatchEvent(new Event('labcharts-profile-switched')); }
  if (reason === 'timeout') await vi.advanceTimersByTimeAsync(5000);
  if (reason === 'replacement') {
    const controller = new AbortController();
    const next = getWearablesSettingsView()!.requestGarminPrompt({ kind: 'credentials' }, controller.signal);
    controller.abort(); expect(await next).toBeNull();
  }
  await task; await flush();
  expect(input.value).toBe(''); expect(dialog()).toBeNull(); expect(attempt.signal.aborted).toBe(true);
  expect(ports.bodies[1]).toEqual({ garmin_cancel: { challenge } });
  expect(ports.finalize).not.toHaveBeenCalled();
  if (reason === 'timeout') expect(document.body.textContent).toContain('expired');
});

it('expires the first prompt after ten minutes without a submission', async () => {
  const task = connect(); await vi.advanceTimersByTimeAsync(600_000); await task;
  expect(dialog()).toBeNull(); expect(ports.post).not.toHaveBeenCalled(); expect(document.body.textContent).toContain('expired');
});

it('aborts in-flight sign-in on disposal and ignores a late grant', async () => {
  let finish!: (result: typeof grant) => void;
  ports.post.mockReturnValueOnce(new Promise<typeof grant>(resolve => { finish = resolve; }));
  const task = connect(); await flush(); submit('private@example.test','secret'); await flush();
  expect(dialog()).toBeNull(); expect(attempt.signal.aborted).toBe(false);
  disposeWearablesSettings(); expect(attempt.signal.aborted).toBe(true);
  finish(grant); await task;
  expect(ports.finalize).not.toHaveBeenCalled(); expect(ports.notify).not.toHaveBeenCalled();
});

it('stops on an unsupported challenge without prompting for another code', async () => {
  ports.post.mockResolvedValueOnce(mfa('unknown'));
  const task = connect(); await flush(); submit('private@example.test','secret'); await task;
  expect(dialog()).toBeNull(); expect(document.body.textContent).toContain('unsupported');
  expect(ports.bodies[1]).toEqual({ garmin_cancel: { challenge } }); expect(ports.finalize).not.toHaveBeenCalled();
});

it('never announces a connection on durable failure or exposes the exception', async () => {
  ports.finalize.mockRejectedValueOnce(Object.assign(new Error('private-token'), { code: 'storage-failure' }));
  const task = connect(); await flush(); submit('private@example.test','secret'); await task;
  expect(document.body.textContent).toContain('Could not save'); expect(document.body.textContent).not.toMatch(/Connected to Garmin|private-token/);
  expect(ports.notify).not.toHaveBeenCalled(); expect(row()?.querySelector('button')?.disabled).toBe(false);
});

it('reports the interrupted window and cooldown without raw errors', async () => {
  ports.connected = true; hydrateWearablesSettingsPanel();
  ports.sync.mockRejectedValueOnce(Object.assign(new GarminError('rate-limited',429,Date.now()+60000), { resumeDate: '2026-01-02' }));
  await actions.handleWearableSyncNow('garmin');
  expect(document.body.textContent).toMatch(/temporarily limited.*2026-01-02.*Retry after/);
});

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { applyGarminConfigured } from '../js/wearable-adapters.js';
import { GarminAttempt, withFreshGarminToken } from '../js/wearables-garmin-auth.js';
import { fetchGarminPersonalInfo } from '../js/wearables-garmin.js';

vi.mock('../shared/garmin-contract.js', async original => ({
  ...await original<typeof import('../shared/garmin-contract.js')>(), GARMIN_CONTRACT_VERSION: 'summary-v1',
}));
const remote = vi.fn<typeof fetch>();
const email = 'unit@example.test', password = ' secret ', challenge = 'x'.repeat(43);
const grant = { kind: 'authorized', access_token: 'synthetic', token_type: 'Bearer', expires_in: 3600 };
const mfa = (method = 'sms') => Response.json({ kind: 'mfa', method, challenge, expiresAt: Date.now() + 9000 }, { status: 202 });
const bodies = (): Record<string, unknown>[] => remote.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
const stored = () => [localStorage, sessionStorage].flatMap(storage => Array.from({ length: storage.length }, (_, i) => {
  const key = storage.key(i)!;
  return [key, storage.getItem(key)];
}));
let attempt: GarminAttempt;
beforeEach(() => {
  vi.useFakeTimers({ now: 1700000000000, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  localStorage.clear(); sessionStorage.clear();
  vi.stubGlobal('fetch', remote.mockReset().mockImplementation(async () => {
    vi.advanceTimersByTime(1000);
    return Response.json(grant);
  }));
  applyGarminConfigured(true);
  attempt = new GarminAttempt(() => true);
});
afterEach(() => { attempt.cancel(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('requires a live attempt, trims only email and never persists inputs', async () => {
  expect(() => attempt.authorized()).toThrow('invalid-input');
  await expect(attempt.mfa('0012')).rejects.toThrow('invalid-input');
  for (const [user, secret] of [['a..b@example.test', password], ['user@', password], [email, ''], [email, 'x'.repeat(1025)]] as const) {
    await expect(attempt.login(user, secret)).rejects.toThrow('invalid-input');
  }
  await expect(attempt.login(` ${email} `, password)).resolves.toEqual({ kind: 'authorized' });
  expect(attempt.authorized()).toEqual({ accessToken: 'synthetic', expiresAt: Date.now() + 3600000 });
  expect(bodies()).toEqual([{ garmin_credentials: { email, password } }]);
  expect(JSON.stringify([attempt, stored()])).not.toMatch(/unit@|secret|synthetic/);
  attempt.cancel();
  expect(() => attempt.authorized()).toThrow('cancelled');
});

it('keeps leading zeros and allows explicit retry only after a confirmed wrong code', async () => {
  remote.mockResolvedValueOnce(mfa()).mockResolvedValueOnce(Response.json({ code: 'invalid-code' }, { status: 422 }));
  expect(await attempt.login(email, password)).toEqual({ kind: 'mfa', method: 'sms', expiresAt: Date.now() + 9000 });
  expect(JSON.stringify([attempt, stored()])).not.toContain(challenge);
  for (const code of ['123', ' 1234', '１２３４']) await expect(attempt.mfa(code)).rejects.toThrow('invalid-input');
  vi.advanceTimersByTime(1000);
  const first = attempt.mfa('0012');
  await expect(attempt.mfa('0012')).rejects.toThrow('in-progress');
  await expect(first).rejects.toThrow('invalid-code');
  vi.advanceTimersByTime(1000);
  await expect(attempt.mfa('0013')).resolves.toEqual({ kind: 'authorized' });
  expect(bodies().slice(1)).toEqual(['0012', '0013'].map(code => ({ garmin_mfa: { challenge, code } })));
});

it('does not invent a delivery method, expires early and sends only the opaque cancellation', async () => {
  remote.mockResolvedValueOnce(mfa('unknown')).mockResolvedValueOnce(Response.json({ kind: 'cancelled' }));
  await expect(attempt.login(email, password)).rejects.toThrow('unsupported-challenge');
  expect(attempt.signal.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(9001);
  expect(attempt.signal.aborted).toBe(true);
  await expect(attempt.mfa('0012')).rejects.toThrow('expired');
  expect(bodies()[1]).toEqual({ garmin_cancel: { challenge } });
});

it('rejects stale work before and after a submission and aborts the request', async () => {
  vi.advanceTimersByTime(600000);
  await expect(attempt.login(email, password)).rejects.toThrow('expired');
  expect(remote).not.toHaveBeenCalled();
  attempt = new GarminAttempt(() => true);
  remote.mockImplementationOnce(async (_url, init) => {
    vi.advanceTimersByTime(600000);
    expect(init?.signal?.aborted).toBe(true);
    return Response.json(grant);
  });
  await expect(attempt.login(email, password)).rejects.toThrow('expired');
  expect(remote).toHaveBeenCalledOnce();
});

it('rejects malformed grants, invalid status pairs and untrusted error text without replay', async () => {
  const bad = [mfa('push'), Response.json(grant, { status: 202 }), Response.json({ ...grant, refresh_token: 'secret' }),
    ...[{ access_token: '' }, { token_type: 'other' }, ...[0, -1, '1', 0.2, Number.MAX_SAFE_INTEGER].map(expires_in => ({ expires_in }))]
      .map(change => Response.json({ ...grant, ...change })), Response.json({ code: password }, { status: 401 })];
  for (const response of bad) {
    remote.mockResolvedValueOnce(response);
    attempt = new GarminAttempt(() => true);
    await expect(attempt.login(email, password)).rejects.toThrow(/invalid-response|upstream-failure/);
    expect(attempt.signal.aborted).toBe(true);
    vi.advanceTimersByTime(1000);
  }
  expect(remote).toHaveBeenCalledTimes(bad.length);
});

it('rereads under lock and refuses same, missing, expiring or different-generation tokens', async () => {
  const reconnect = vi.fn(async () => {});
  const token = { accessToken: 'new', expiresAt: Date.now() + 61000 };
  const owner = { profile: 'p', generation: 7, check: () => {}, reconnect, latest: async () => ({ version: 7, token }) };
  expect(await Promise.all([withFreshGarminToken(owner, 'old'), withFreshGarminToken(owner, 'old')])).toEqual(['new', 'new']);
  await expect(withFreshGarminToken({ ...owner, generation: 8 })).rejects.toThrow('disconnected');
  expect(reconnect).not.toHaveBeenCalled();
  for (const value of [null, token, { ...token, accessToken: '' }, { accessToken: 'other', expiresAt: Date.now() + 60000 }]) {
    await expect(withFreshGarminToken({ ...owner, latest: async () => ({ version: 7, token: value }) }, 'new')).rejects.toThrow('needs-reauth');
  }
  expect(reconnect).toHaveBeenCalledTimes(4);
  expect(remote).not.toHaveBeenCalled();
});

it('retries just the rejected GET once with a different token and stops on a second 401', async () => {
  const reconnect = vi.fn(async () => {});
  const owner = { profile: 'p', generation: 1, check: () => {}, reconnect, latest: async () => ({ version: 1,
    token: { accessToken: remote.mock.calls.length ? 'second' : 'first', expiresAt: Date.now() + 90000 } }) };
  remote.mockImplementation(async () => { vi.advanceTimersByTime(1000); return new Response(null, { status: 401 }); });
  await expect(fetchGarminPersonalInfo({ signal: attempt.signal, retries: 3, check: owner.check,
    token: (rejected, terminal) => withFreshGarminToken(owner, rejected, terminal) })).rejects.toThrow('needs-reauth');
  expect(bodies()).toMatchObject([{ headers: { Authorization: 'Bearer first' } }, { headers: { Authorization: 'Bearer second' } }]);
  expect(reconnect).toHaveBeenCalledOnce();
});

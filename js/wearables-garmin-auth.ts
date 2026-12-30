import { isGarminToken, type GarminMethod } from '../shared/garmin-contract.js';
import { GarminError, garminPost, type GarminSubmission } from './wearables-garmin.js';
import { isWearableAdapterAvailable } from './wearable-adapters.js';

export interface GarminToken { accessToken: string; expiresAt: number }
export type GarminStep = { kind: 'authorized' } | { kind: 'mfa'; method: GarminMethod; expiresAt: number };

function validEmail(email: string) {
  const [local, domain, extra] = email.split('@');
  return email.length <= 254 && extra === undefined && !!local && !!domain && local.length <= 64 && !local.includes('..')
    && !local.startsWith('.') && !local.endsWith('.') && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(local)
    && domain.includes('.') && domain.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part));
}

// Only a prompt descriptor leaves the attempt. Neither challenge nor token is serializable.
export class GarminAttempt {
  #controller = new AbortController();
  readonly signal = this.#controller.signal;
  #deadline = Date.now() + 600_000;
  #timer = setTimeout(() => this.cancel(), 600_000);
  #challenge = '';
  #token: GarminToken | null = null;
  #busy = false;
  #submits = 0;
  #current: () => boolean;

  constructor(current: () => boolean) { this.#current = current; }

  check() {
    if (Date.now() >= this.#deadline) { this.cancel(); throw new GarminError('expired'); }
    if (this.signal.aborted || !this.#current()) { this.cancel(); throw new GarminError('cancelled'); }
    if (!isWearableAdapterAvailable('garmin')) { this.cancel(); throw new GarminError('deployment-unavailable'); }
  }

  cancel() {
    clearTimeout(this.#timer);
    const challenge = this.#challenge;
    this.#challenge = '';
    this.#token = null;
    this.#controller.abort();
    if (challenge) void garminPost(async () => ({ garmin_cancel: { challenge } }), AbortSignal.timeout(15_000)).catch(() => {});
  }

  authorized() {
    this.check();
    if (!this.#token) throw new GarminError('invalid-input');
    if (this.#token.expiresAt <= Date.now() + 60_000) throw new GarminError('expired');
    return this.#token;
  }

  async login(email: string, password: string) {
    this.check();
    if (this.#challenge || typeof email !== 'string' || !validEmail(email.trim()) || typeof password !== 'string'
        || !password.length || password.length > 1024) throw new GarminError('invalid-input');
    return this.#submit({ garmin_credentials: { email: email.trim(), password } });
  }

  async mfa(code: string) {
    this.check();
    if (!this.#challenge || typeof code !== 'string' || !/^\d{4,10}$/.test(code)) throw new GarminError('invalid-input');
    return this.#submit({ garmin_mfa: { challenge: this.#challenge, code } });
  }

  async #submit(payload: GarminSubmission): Promise<GarminStep> {
    if (this.#busy || this.#token) throw new GarminError('in-progress');
    this.#busy = true;
    const verifying = !!this.#challenge;
    if (verifying) this.#submits++;
    try {
      const { data, status } = await garminPost(async () => { this.check(); return payload; }, this.signal);
      this.check();
      if (!data || Object.keys(data).length !== 4) throw new GarminError('invalid-response');
      const { challenge, expiresAt, method, access_token, expires_in } = data;
      if (!verifying && status === 202 && data.kind === 'mfa' && typeof challenge === 'string' && /^[\w-]{43}$/.test(challenge)
          && typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt) && expiresAt <= 8.64e15
          && (method === 'email' || method === 'sms' || method === 'unknown')) {
        this.#challenge = challenge;
        this.#deadline = Math.min(this.#deadline, expiresAt);
        if (method === 'unknown') throw new GarminError('unsupported-challenge');
        this.check();
        clearTimeout(this.#timer);
        this.#timer = setTimeout(() => this.cancel(), this.#deadline - Date.now());
        return { kind: 'mfa', method, expiresAt: this.#deadline };
      }
      if (status !== 200 || data.kind !== 'authorized' || data.token_type !== 'Bearer' || !isGarminToken(access_token)
          || typeof expires_in !== 'number' || !Number.isSafeInteger(expires_in) || expires_in <= 0
          || Date.now() + expires_in * 1000 > 8.64e15) throw new GarminError('invalid-response');
      this.#challenge = '';
      this.#token = { accessToken: access_token, expiresAt: Date.now() + expires_in * 1000 };
      return { kind: 'authorized' };
    } catch (error) {
      this.check();
      if (!(verifying && this.#submits < 3 && error instanceof GarminError && error.status === 422 && error.code === 'invalid-code')) this.cancel();
      throw error;
    } finally { this.#busy = false; }
  }
}

export function garminLifecycle<T>(profile: string, run: () => Promise<T>): Promise<T> {
  if (!globalThis.navigator?.locks?.request) throw new GarminError('deployment-unavailable');
  return navigator.locks.request(`getbased:garmin:lifecycle:${profile}`, run);
}

interface TokenOwner {
  profile: string;
  generation: number;
  check: () => void;
  latest: () => Promise<{ version: number; token: GarminToken | null }>;
  reconnect: () => Promise<void>;
}
export function withFreshGarminToken(owner: TokenOwner, rejected?: string, terminal = false) {
  return garminLifecycle(owner.profile, async () => {
    owner.check();
    const { version, token } = await owner.latest();
    owner.check();
    if (version !== owner.generation) throw new GarminError('disconnected');
    if (!terminal && token && isGarminToken(token.accessToken) && token.accessToken !== rejected
        && Number.isSafeInteger(token.expiresAt) && token.expiresAt <= 8.64e15 && token.expiresAt > Date.now() + 60_000) {
      return token.accessToken;
    }
    await owner.reconnect();
    throw new GarminError('needs-reauth');
  });
}

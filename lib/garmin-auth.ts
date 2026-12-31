import { createHmac, randomBytes } from 'node:crypto';
import OAuth from 'oauth-1.0a';
import { CookieJar } from 'tough-cookie';
import {
  GARMIN_ACTIONS, GARMIN_SERVICE_URL, garminExchangeUrl, garminPreauthUrl, garminSsoUrls, isGarminToken,
  type GarminAuthResult, type GarminErrorCode, type GarminMethod,
} from '../shared/garmin-contract.js';
import type { ProxyRelayRequest } from './proxy-policy.js';
import type { ProxyRequestOptions } from './proxy-network.js';
import { proxyJsonResponse } from './proxy-response.js';
import { fetchWithValidatedRedirects, readResponseTextWithCap } from './proxy-upstream.js';

export interface GarminConfig {
  clientId: string; consumer: OAuth.Consumer; audience: string; service: string;
}

function configured(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,512}$/.test(value)
    && !/(?:placeholder|change[-_]?me|replace[-_]?me|^your[-_]|^example|^dummy|^(?:undefined|null|todo|default|x+)$|[<>{}])/i.test(value);
}

export function readGarminConfig(env: Record<string, unknown> = process.env): GarminConfig | null {
  const { GARMIN_CLIENT_ID: clientId, GARMIN_CONSUMER_KEY: key, GARMIN_CONSUMER_SECRET: secret,
    GARMIN_AUDIENCE: audience, GARMIN_SERVICE_URL: service } = env;
  if (env.GARMIN_ENABLED !== 'true' || env.GARMIN_SINGLE_PROCESS !== 'true'
      || !configured(clientId) || !configured(key) || !configured(secret) || !configured(audience)
      || service !== GARMIN_SERVICE_URL) return null;
  return { clientId, consumer: { key, secret }, audience, service };
}

export class GarminFailure extends Error {
  readonly status: number;
  readonly code: GarminErrorCode;
  readonly retry: string | undefined;
  constructor(status = 502, code: GarminErrorCode = 'upstream-failure', retry?: string) {
    super(code);
    this.status = status;
    this.code = code;
    this.retry = retry;
  }
}

export function garminFailureResponse(req: ProxyRelayRequest, error: unknown): Response {
  const { status, code, retry } = error instanceof GarminFailure ? error : new GarminFailure();
  return proxyJsonResponse(req, status, { code, error: code }, retry ? () => ({ 'Retry-After': retry }) : undefined);
}

function retrySeconds(value: string | null): string | undefined {
  if (!value) return undefined;
  if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return String(Number(value));
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toUTCString() !== value) return undefined;
  return String(Math.max(0, Math.ceil((date.getTime() - Date.now()) / 1000)));
}

const json = 'application/json';
const form = 'application/x-www-form-urlencoded';
// Diagnostic trail for server logs only: step names, statuses and Garmin response
// type codes. Never log tokens, cookies, emails or provider messages. Silent unless
// GARMIN_DEBUG=true so the privacy contract test keeps console output at zero.
function logStep(step: string, data: Record<string, unknown> = {}) {
  if (process.env.GARMIN_DEBUG !== 'true') return;
  try { console.log('[garmin]', step, JSON.stringify(data)); } catch { /* logging is best-effort */ }
}
export async function garminStep(url: string, options: ProxyRequestOptions, signal: AbortSignal,
  mime: string | readonly string[], jar?: CookieJar, allowEmpty = false, label = 'step'): Promise<string | null> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  deadline.throwIfAborted();
  const accepted = typeof mime === 'string' ? [mime] : mime;
  const cookie = jar?.getCookieStringSync(url);
  const headers = { Accept: accepted.join(', '), ...options.headers, ...(cookie ? { Cookie: cookie } : {}) };
  let response: Response;
  try {
    response = await fetchWithValidatedRedirects(url, { ...options, headers }, {
      signal: deadline, maxRedirects: 0, validateUrl: candidate => candidate === url,
    });
  } catch (error) {
    logStep(`${label}-fetch-error`, { message: error instanceof Error ? error.message.slice(0, 160) : 'unknown' });
    throw error;
  }
  try {
    const { status } = response;
    const retry = retrySeconds(response.headers.get('retry-after'));
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
    if (status === 429) { logStep(label, { status, retry }); throw new GarminFailure(status, 'rate-limited', retry); }
    if (status >= 500) { logStep(label, { status }); throw new GarminFailure(status, 'upstream-failure', status === 503 ? retry : undefined); }
    if (!jar && (status === 401 || status === 403)) {
      logStep(label, { status });
      throw new GarminFailure(status, status === 401 ? 'unauthorized' : 'forbidden');
    }
    if (status === 204 && allowEmpty) return null;
    if (status !== 200 || !accepted.includes(contentType)) {
      let responseType: unknown = null;
      try {
        const parsed: unknown = JSON.parse(await response.text());
        if (record(parsed) && record(parsed.responseStatus)) responseType = parsed.responseStatus.type;
      } catch { /* body is not JSON; status and content type are enough */ }
      logStep(label, { status, contentType, responseType });
      if (!jar) throw new GarminFailure(502, status >= 400 ? 'permanent-failure' : 'contract-failure');
      throw new GarminFailure();
    }
    if (jar) for (const entry of response.headers.getSetCookie()) jar.setCookieSync(entry, url);
    const text = await readResponseTextWithCap(response, jar ? 256 * 1024 : 1024 * 1024);
    deadline.throwIfAborted();
    return text;
  } finally {
    if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export function garminObject(text: string | null): Record<string, unknown> {
  const value: unknown = JSON.parse(text ?? 'null');
  if (!record(value) || 'error' in value || 'errors' in value) throw new GarminFailure();
  return value;
}

// Pass decoded fields once. The signer handles RFC 5849 encoding, sorting and header construction.
export function signGarminRequest(consumer: OAuth.Consumer, method: 'GET' | 'POST', url: string,
  fields = new URLSearchParams(), token?: OAuth.Token): string {
  const signer = new OAuth({ consumer, signature_method: 'HMAC-SHA1',
    hash_function: (base, key) => createHmac('sha1', key).update(base).digest('base64') });
  const target = new URL(url);
  const entries = [...target.searchParams, ...fields];
  const data = Object.fromEntries(entries);
  if (Object.keys(data).length !== entries.length) throw new GarminFailure();
  target.search = '';
  return signer.toHeader(signer.authorize({ method, url: target.href, data }, token)).Authorization;
}

async function completeTicket(config: GarminConfig, jar: CookieJar, signal: AbortSignal,
  ticket: unknown): Promise<GarminAuthResult> {
  if (!isGarminToken(ticket)) throw new GarminFailure();
  const preauth = garminPreauthUrl(ticket, config.service);
  // Observed 2026-12-30: Garmin answers preauthorized with 200 text/plain (form-encoded body).
  const params = new URLSearchParams(await garminStep(preauth, {
    method: 'GET', headers: { Authorization: signGarminRequest(config.consumer, 'GET', preauth) },
  }, signal, [form, 'text/plain'], jar, false, 'preauth') ?? '');
  const key = params.get('oauth_token');
  const secret = params.get('oauth_token_secret');
  const mfa = params.get('mfa_token');
  if (params.size !== new Set(params.keys()).size || !isGarminToken(key) || !isGarminToken(secret)
      || (mfa !== null && !isGarminToken(mfa)) || params.has('error')) throw new GarminFailure();
  logStep('preauth-ok', { hasToken: !!key, hasSecret: !!secret, hasMfa: !!mfa });
  const fields = new URLSearchParams({ audience: config.audience });
  if (mfa) fields.set('mfa_token', mfa);
  const url = garminExchangeUrl();
  const authorization = signGarminRequest(config.consumer, 'POST', url, fields, { key, secret });
  const exchanged = garminObject(await garminStep(url, {
    method: 'POST', body: fields.toString(), headers: { 'Content-Type': form, Authorization: authorization },
  }, signal, json, jar, false, 'exchange'));
  logStep('exchange-ok', { keys: Object.keys(exchanged).sort() });
  const access_token = exchanged.access_token;
  const token_type = exchanged.token_type;
  const expires_in = exchanged.expires_in;
  const problem = !isGarminToken(access_token) ? 'access-token'
    : typeof token_type !== 'string' || token_type.toLowerCase() !== 'bearer' ? 'token-type'
    : typeof expires_in !== 'number' ? 'expires-in-type'
    : !Number.isSafeInteger(expires_in) ? 'expires-in-not-integer'
    : expires_in <= 0 ? 'expires-in-range'
    : Date.now() + expires_in * 1000 > 8.64e15 ? 'expires-in-overflow' : null;
  logStep('exchange-check', { ok: problem === null, problem,
    tokenType: typeof token_type === 'string' ? token_type.slice(0, 24) : typeof token_type,
    expiresIn: typeof expires_in === 'number' ? expires_in : String(expires_in).slice(0, 32),
    accessTokenLength: typeof access_token === 'string' ? access_token.length : typeof access_token });
  if (problem !== null || typeof access_token !== 'string' || typeof expires_in !== 'number') throw new GarminFailure();
  return { kind: 'authorized', access_token, token_type: 'Bearer', expires_in };
}

interface Challenge {
  jar: CookieJar; method: GarminMethod; verify: string; expiresAt: number; attempts: number;
  busy: boolean; controller: AbortController; timer: NodeJS.Timeout;
}
const challenges = new Map<string, Challenge>();
function drop(handle: string) {
  const state = challenges.get(handle);
  if (!state) return;
  challenges.delete(handle);
  clearTimeout(state.timer);
  state.controller.abort();
}

// Observed 2026-12-29: the SSO response sets SESSION (plus tracking/Cloudflare cookies).
function hasSession(jar: CookieJar, url: string): boolean {
  return jar.getCookiesSync(url).some(cookie => cookie.key === 'SESSION' && !!cookie.value);
}

async function submit(url: string, body: Record<string, unknown>, signal: AbortSignal, jar: CookieJar, label: string) {
  if (!hasSession(jar, url)) { logStep(label, { hasSession: false }); throw new GarminFailure(); }
  const result = garminObject(await garminStep(url, {
    method: 'POST', headers: { 'Content-Type': json }, body: JSON.stringify(body),
  }, signal, json, jar, false, label));
  if (!record(result.responseStatus) || typeof result.responseStatus.type !== 'string') throw new GarminFailure();
  logStep(label, { responseType: result.responseStatus.type });
  return { type: result.responseStatus.type, result };
}

async function login(config: GarminConfig, email: string, password: string, signal: AbortSignal): Promise<GarminAuthResult> {
  const jar = new CookieJar();
  const urls = garminSsoUrls(config.clientId, config.service);
  const page = await garminStep(urls.signIn, { method: 'GET' }, signal, 'text/html', jar, false, 'sign-in');
  if (!page?.includes('<title>Garmin SSO Portal</title>')) throw new GarminFailure(422, 'unsupported-challenge');
  const { type, result } = await submit(urls.login, { username: email, password, rememberMe: false }, signal, jar, 'login');
  if (type === 'INVALID_CREDENTIALS') throw new GarminFailure(401, 'invalid-credentials');
  if (type === 'SUCCESSFUL') return completeTicket(config, jar, signal, result.serviceTicketId);
  if (type !== 'MFA_REQUIRED') throw new GarminFailure(422, 'unsupported-challenge');
  if (!hasSession(jar, urls.verify)) throw new GarminFailure();
  if (challenges.size >= 64) throw new GarminFailure(503, 'deployment-unavailable', '60');
  const raw = record(result.customerMfaInfo) ? result.customerMfaInfo.mfaLastMethodUsed : null;
  const method = raw === 'sms' || raw === 'email' ? raw : 'unknown';
  const challenge = randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + 600_000;
  challenges.set(challenge, { jar, method, verify: urls.verify, expiresAt, attempts: 0, busy: false,
    controller: new AbortController(), timer: setTimeout(() => drop(challenge), 600_000).unref() });
  return { kind: 'mfa', challenge, method, expiresAt };
}

async function verify(config: GarminConfig, handle: string, code: string, signal: AbortSignal): Promise<GarminAuthResult> {
  const state = challenges.get(handle);
  if (!state || state.expiresAt <= Date.now() || state.verify !== garminSsoUrls(config.clientId, config.service).verify) {
    drop(handle);
    throw new GarminFailure(410, 'expired');
  }
  if (state.busy) throw new GarminFailure(409, 'in-progress');
  state.busy = true;
  let retry = false;
  try {
    if (state.method === 'unknown') throw new GarminFailure(422, 'unsupported-challenge');
    const active = AbortSignal.any([signal, state.controller.signal]);
    state.attempts++;
    const { type, result } = await submit(state.verify, {
      mfaMethod: state.method, mfaVerificationCode: code, rememberMyBrowser: false, reconsentList: [], mfaSetup: false,
    }, active, state.jar, 'mfa-verify');
    if (type === 'INVALID_CODE' && result.retryable === true) {
      retry = state.attempts < 3 && hasSession(state.jar, state.verify);
      throw retry ? new GarminFailure(422, 'invalid-code') : new GarminFailure(410, 'expired');
    }
    if (type !== 'SUCCESSFUL') throw new GarminFailure(422, 'unsupported-challenge');
    return await completeTicket(config, state.jar, active, result.serviceTicketId);
  } catch (error) {
    if (state.controller.signal.aborted) throw new GarminFailure(410, 'expired');
    throw error;
  } finally {
    if (retry) state.busy = false;
    else drop(handle);
  }
}

function validEmail(value: string): boolean {
  if (value.length > 254) return false;
  const [local, domain, extra] = value.split('@');
  return extra === undefined && !!local && !!domain && local.length <= 64 && !local.includes('..')
    && !local.startsWith('.') && !local.endsWith('.') && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(local)
    && domain.includes('.') && domain.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part));
}

export async function handleGarminAuthRequest(payload: Record<string, unknown>, req: ProxyRelayRequest,
  config: GarminConfig | null, bytes: number): Promise<Response> {
  const action = GARMIN_ACTIONS.find(name => Object.hasOwn(payload, name));
  const input = action && payload[action];
  const invalid = () => proxyJsonResponse(req, 400, { code: 'invalid-input', error: 'invalid-input', action });
  if (bytes > 8192 || Object.keys(payload).length !== 1 || !record(input)
      || Object.keys(input).length !== (action === 'garmin_cancel' ? 1 : 2)) return invalid();
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(45_000)]);
  try {
    let result: GarminAuthResult;
    if (action === 'garmin_credentials') {
      const { email, password } = input;
      if (typeof email !== 'string' || !validEmail(email.trim()) || typeof password !== 'string'
          || !password.length || password.length > 1024) return invalid();
      if (!config) throw new GarminFailure(503, 'deployment-unavailable');
      result = await login(config, email.trim(), password, signal);
    } else {
      const { challenge, code } = input;
      if (typeof challenge !== 'string' || !/^[\w-]{43}$/.test(challenge)) return invalid();
      if (action === 'garmin_cancel') {
        drop(challenge);
        result = { kind: 'cancelled' };
      } else {
        if (typeof code !== 'string' || !/^\d{4,10}$/.test(code)) return invalid();
        if (!config) throw new GarminFailure(503, 'deployment-unavailable');
        result = await verify(config, challenge, code, signal);
      }
    }
    return proxyJsonResponse(req, result.kind === 'mfa' ? 202 : 200, result);
  } catch (error) { return garminFailureResponse(req, error); }
}

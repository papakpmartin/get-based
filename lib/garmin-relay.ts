import {
  GARMIN_CONTRACT_VERSION, hasGarminSummary, isGarminDisplayName, isGarminProfileId,
} from '../shared/garmin-contract.js';
import {
  GarminFailure, garminFailureResponse, garminObject, garminStep, handleGarminAuthRequest, readGarminConfig,
} from './garmin-auth.js';
import {
  isGetbasedOperatedRelayHost, proxyCorsHeaders, validateGarminDataRequest,
  type ProxyCaller, type ProxyRelayRequest, type ProxyValidation,
} from './proxy-policy.js';
import { proxyJsonResponse } from './proxy-response.js';

export { GARMIN_ACTIONS } from '../shared/garmin-contract.js';

export function garminDevCaller(req: import('node:http').IncomingMessage): ProxyCaller {
  // The dev server accepts direct HTTP only. Never trust forwarded origins or client IDs.
  const host = req.headers.host ?? '';
  const url = new URL(`http://${host}/api/proxy`);
  if (url.host !== host.toLowerCase() && `${url.host}:80` !== host.toLowerCase()) throw new Error('Invalid Host');
  return { url: url.href, headers: new Headers({ host, origin: req.headers.origin ?? '',
    'x-forwarded-for': req.socket.remoteAddress || 'unknown-client' }) };
}

export async function handleDevGarminRelay(payload: Record<string, unknown>, caller: ProxyRelayRequest,
  env: Record<string, unknown>, bytes: number, classify: (input: unknown) => ProxyValidation<{ operation: string }>) {
  const { enforceProxyRateLimit } = await import('./proxy-rate-limit.js');
  const limit = await enforceProxyRateLimit(caller, { allowInstanceFallback: !isGetbasedOperatedRelayHost(caller) });
  if (limit.unavailable || limit.limited) {
    return proxyJsonResponse(caller, limit.unavailable ? 503 : 429,
      { code: limit.unavailable ? 'deployment-unavailable' : 'rate-limited' },
      () => ({ 'Retry-After': String(limit.retryAfterSeconds) }));
  }
  const classified = classify(payload);
  if (!classified.ok) return proxyJsonResponse(caller, 400, { error: classified.error });
  return handleGarminRelay(payload, caller, env, bytes);
}

function allowedCaller(req: ProxyCaller): boolean {
  return !isGetbasedOperatedRelayHost(req) && req.headers.get('origin') === new URL(req.url).origin;
}

export function garminDeployment(req: ProxyCaller, env: Record<string, unknown>) {
  return allowedCaller(req) && hasGarminSummary(GARMIN_CONTRACT_VERSION) ? readGarminConfig(env) : null;
}

export async function handleGarminRelay(payload: Record<string, unknown>, req: ProxyRelayRequest,
  env: Record<string, unknown>, bytes: number): Promise<Response> {
  if (!allowedCaller(req)) return proxyJsonResponse(req, 403, {
    code: 'SELF_HOST_ONLY_PROVIDER', error: 'This provider requires a user-controlled deployment.',
  });
  const config = garminDeployment(req, env);
  try {
    if (!config && !Object.hasOwn(payload, 'garmin_cancel')) throw new GarminFailure(503, 'deployment-unavailable');
    if (!Object.hasOwn(payload, 'url')) return handleGarminAuthRequest(payload, req, config, bytes);
    const request = validateGarminDataRequest(payload);
    if (!request.ok) throw new GarminFailure(400, 'invalid-input');
    const { url, headers, day } = request;
    const text = await garminStep(url, { method: 'GET', headers }, req.signal, 'application/json', undefined, !!day).catch((error: unknown) => {
      if (error instanceof GarminFailure) throw error;
      if (error instanceof Error && 'code' in error && typeof error.code === 'string' && /^PROXY_(REDIRECT_|RESPONSE_TOO_LARGE)/.test(error.code)) {
        throw new GarminFailure(502, 'contract-failure');
      }
      throw error;
    });
    if (text === null) return new Response(null, { status: 204, headers: proxyCorsHeaders(req) });
    let data: Record<string, unknown>;
    try { data = garminObject(text); }
    catch { throw new GarminFailure(502, 'contract-failure'); }
    if (day === null) {
      const { profileId, displayName } = data;
      if (!isGarminProfileId(profileId) || !isGarminDisplayName(displayName)) throw new GarminFailure(502, 'contract-failure');
      return proxyJsonResponse(req, 200, { profileId, displayName });
    }
    const { calendarDate, totalSteps } = data;
    if (calendarDate !== day || typeof totalSteps !== 'number' || !Number.isSafeInteger(totalSteps)
        || totalSteps < 0 || totalSteps > 200_000) throw new GarminFailure(502, 'contract-failure');
    return proxyJsonResponse(req, 200, { calendarDate, totalSteps });
  } catch (error) { return garminFailureResponse(req, error); }
}

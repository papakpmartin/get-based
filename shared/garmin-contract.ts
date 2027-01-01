export type GarminContractVersion = 'disabled' | 'summary-v1' | 'summary-v2' | 'summary-v3';
export const GARMIN_CONTRACT_VERSION: GarminContractVersion = 'disabled';
export function hasGarminSummary(version: GarminContractVersion): boolean {
  return version === 'summary-v3';
}

export const GARMIN_ACTIONS = ['garmin_credentials', 'garmin_mfa', 'garmin_cancel'] as const;
export type GarminAction = typeof GARMIN_ACTIONS[number];
export type GarminMethod = 'sms' | 'email' | 'unknown';
export type GarminAuthResult =
  | { kind: 'mfa'; challenge: string; method: GarminMethod; expiresAt: number }
  | { kind: 'authorized'; access_token: string; token_type: 'Bearer'; expires_in: number }
  | { kind: 'cancelled' };
export type GarminErrorCode = 'invalid-input' | 'invalid-credentials' | 'invalid-code' | 'expired'
  | 'unsupported-challenge' | 'in-progress' | 'deployment-unavailable' | 'rate-limited'
  | 'upstream-failure' | 'contract-failure' | 'permanent-failure' | 'unauthorized' | 'forbidden' | 'SELF_HOST_ONLY_PROVIDER';

export function isGarminDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
export function isGarminDisplayName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}
export function isGarminProfileId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
export function isGarminToken(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,8192}$/.test(value);
}

const api = 'https://connectapi.garmin.com';
const sso = 'https://sso.garmin.com/mobile';
// Mobile service URL targeted by the GCM_ANDROID_DARK client identity.
// Observed 2026-12-29 against the live SSO page; keep operator-verified before enablement.
export const GARMIN_SERVICE_URL = 'https://mobile.integration.garmin.com/gcm/android';
export const garminProfileUrl = () => `${api}/userprofile-service/socialProfile`;
export function garminSummaryUrl(displayName: string, day: string): string {
  if (!isGarminDisplayName(displayName) || !isGarminDay(day)) throw new RangeError('Invalid Garmin summary');
  return `${api}/usersummary-service/usersummary/daily/${encodeURIComponent(displayName)}?calendarDate=${day}`;
}
function validateGarminDayRange(start: string, end: string): void {
  if (!isGarminDay(start) || !isGarminDay(end) || start > end || Date.parse(end) - Date.parse(start) > 364 * 86_400_000) {
    throw new RangeError('Invalid Garmin day range');
  }
}
export function garminDailySummariesUrl(start: string, end: string): string {
  validateGarminDayRange(start, end);
  return `${api}/usersummary-service/v2/dailysummaries?startDate=${start}&endDate=${end}`;
}
export function garminHrvRangeUrl(start: string, end: string): string {
  validateGarminDayRange(start, end);
  return `${api}/hrv-service/hrv/daily/${start}/${end}`;
}
export function garminWeightRangeUrl(start: string, end: string): string {
  validateGarminDayRange(start, end);
  return `${api}/weight-service/weight/dateRange?startDate=${start}&endDate=${end}`;
}
export function garminSleepDayUrl(displayName: string, day: string): string {
  if (!isGarminDisplayName(displayName) || !isGarminDay(day)) throw new RangeError('Invalid Garmin sleep day');
  return `${api}/wellness-service/wellness/dailySleepData/${encodeURIComponent(displayName)}?date=${day}&nonSleepBufferMinutes=60`;
}
export function garminHeartRateDayUrl(displayName: string, day: string): string {
  if (!isGarminDisplayName(displayName) || !isGarminDay(day)) throw new RangeError('Invalid Garmin heart-rate day');
  return `${api}/wellness-service/wellness/dailyHeartRate/${encodeURIComponent(displayName)}?date=${day}`;
}
export function garminSsoUrls(clientId: string, service: string) {
  const params = new URLSearchParams({ clientId, locale: 'en-US', service });
  return {
    signIn: `${sso}/sso/en/sign-in?${new URLSearchParams({ clientId })}`,
    login: `${sso}/api/login?${params}`,
    verify: `${sso}/api/mfa/verifyCode?${params}`,
  };
}
export function garminPreauthUrl(ticket: string, service: string): string {
  const params = new URLSearchParams({ ticket, 'login-url': service, 'accepts-mfa-tokens': 'true' });
  return `${api}/oauth-service/oauth/preauthorized?${params}`;
}
export const garminExchangeUrl = () => `${api}/oauth-service/oauth/exchange/user/2.0`;

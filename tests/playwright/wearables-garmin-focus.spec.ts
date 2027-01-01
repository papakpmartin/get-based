import { expect, test } from '@playwright/test';

test('keyboard Garmin Connect restores focus after credentials Escape and MFA Cancel', async ({ page }) => {
  // Serve the candidate contract and synthetic login only to this test page.
  await page.route('**/shared/garmin-contract.js', async route => {
    const response = await route.fetch();
    const source = await response.text();
    await route.fulfill({ response, body: source.replace("GARMIN_CONTRACT_VERSION = 'disabled'", "GARMIN_CONTRACT_VERSION = 'summary-v3'") });
  });
  await page.route('**/api/proxy', route => {
    const request = route.request().postDataJSON();
    if (request.wearable_runtime_config) return route.fulfill({ json: { configured: { garmin: true } } });
    if (request.garmin_credentials) return route.fulfill({ status: 202,
      json: { kind: 'mfa', method: 'sms', challenge: 'z'.repeat(43), expiresAt: Date.now() + 60_000 } });
    if (request.garmin_cancel) return route.fulfill({ json: { kind: 'cancelled' } });
    return route.fulfill({ status: 400 });
  });
  await page.route('**/synthetic-garmin-settings', route => route.fulfill({ contentType: 'text/html',
    body: '<!doctype html><section id="wearables-section"></section>' }));
  await page.goto('/synthetic-garmin-settings');
  await page.evaluate(async () => {
    const statePath = '/js/state.js', profilePath = '/js/profile.js', connectPath = '/js/wearables-connect.js';
    const settingsPath = '/js/wearables-settings-panel.js';
    const [{ state }, profile, connect, settings] = await Promise.all([
      import(statePath) as Promise<typeof import('../../js/state.js')>,
      import(profilePath) as Promise<typeof import('../../js/profile.js')>,
      import(connectPath) as Promise<typeof import('../../js/wearables-connect.js')>,
      import(settingsPath) as Promise<typeof import('../../js/wearables-settings-panel.js')>,
    ]);
    state.currentProfile = profile.getActiveProfileId();
    state.importedData = profile.createDefaultProfileData();
    await connect.loadWearableRuntimeConfig({ waitForFetch: true });
    settings.hydrateWearablesSettingsPanel();
  });

  const row = page.locator('[data-adapter="garmin"]');
  await row.locator('summary').press('Enter');
  const connect = row.getByRole('button', { name: 'Connect Garmin Connect' });
  const consent = page.getByRole('alertdialog', { name: 'Garmin Connect sign-in consent' });
  const prompt = page.getByRole('dialog', { name: 'Garmin Connect', exact: true });
  for (const stage of ['credentials', 'mfa']) {
    await connect.press('Enter');
    await expect(connect).toBeDisabled();
    await consent.getByRole('button', { name: 'Continue' }).press('Enter');
    await expect(prompt.getByLabel('Email')).toBeFocused();
    if (stage === 'credentials') await page.keyboard.press('Escape');
    else {
      await prompt.getByLabel('Email').fill('synthetic@example.test');
      await prompt.getByLabel('Password').fill('synthetic-only');
      await prompt.getByRole('button', { name: 'Sign in' }).press('Enter');
      await expect(prompt.getByLabel('Verification code')).toBeFocused();
      await prompt.getByRole('button', { name: 'Cancel' }).press('Enter');
    }
    await expect(prompt).toHaveCount(0);
    await expect(connect).toBeEnabled();
    await expect(connect).toBeFocused();
  }
});

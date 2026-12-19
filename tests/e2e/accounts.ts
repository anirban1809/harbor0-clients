import { expect, type Page } from '@playwright/test';

// The local API that `npm run dev:api` serves, with development sign-in.
const API = 'http://127.0.0.1:8787';
export const PASSWORD = 'Development-only-123!';
/** The verification code development sign-in accepts. */
export const CODE = '123456';

/**
 * A new, verified local account. Each run makes its own, so tests don't depend on what earlier
 * runs left in the shared alice and bob accounts (end-to-end encryption, rate limits, files).
 */
export async function freshAccount(prefix: string) {
  const username = `${prefix}${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `${username}@example.test`;
  const post = async (path: string, body: object) => {
    const response = await fetch(API + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok)
      throw new Error(`${path} failed: ${response.status} ${await response.text()}`);
    return response.json();
  };
  await post('/v1/auth/signup', { email, password: PASSWORD, username, displayName: prefix });
  await post('/v1/auth/confirm', { email, code: CODE });
  // Signed in once, so its profile exists and others can find it by username.
  const { accessToken } = await post('/v1/auth/login', { email, password: PASSWORD });
  const me = await fetch(API + '/v1/users/me', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!me.ok) throw new Error(`/v1/users/me failed: ${me.status}`);
  return { email, username };
}

/**
 * Finishes signing in on a page showing the sign-in form, or one it already filled in: a new
 * account is asked how to protect its files first, and keeps Standard.
 */
export async function signIn(page: Page, email?: string) {
  if (email) {
    await page.getByLabel('Email', { exact: true }).fill(email);
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  }
  const myDrive = page.getByRole('heading', { name: 'My Drive', exact: true });
  const protect = page.getByRole('heading', { name: 'Protect your files', exact: true });
  await expect(myDrive.or(protect)).toBeVisible({ timeout: 15000 });
  if (await protect.isVisible()) {
    await expect(page.getByRole('radio', { name: 'Standard', exact: true })).toBeChecked();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
  }
  await expect(myDrive).toBeVisible();
}

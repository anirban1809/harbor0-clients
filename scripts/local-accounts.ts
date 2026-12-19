import { ApiClient, createTransport } from '@harbor/api-client';

// Fresh accounts on the local development API, so a check doesn't depend on what earlier runs
// left in the shared alice and bob accounts: end-to-end encryption turned on with an unknown
// passphrase, hundreds of folders that use up the per-user rate limit on a first sync, and so on.

export const PASSWORD = 'Development-only-123!';
/** The verification code development sign-in accepts. */
export const CODE = '123456';

async function post(base: string, path: string, body: object) {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path} failed: ${response.status} ${await response.text()}`);
  return response.json();
}

/** Signs in to the local API as a new device, and returns a client for it. */
export async function signInApi(base: string, email: string, deviceName = 'Local test') {
  const session = await post(base, '/v1/auth/login', {
    email,
    password: PASSWORD,
    deviceName,
    platform: 'MACOS',
  });
  const api = new ApiClient(createTransport(base, async () => session.accessToken));
  return { api, session };
}

/**
 * A new, verified local account, signed in once so its profile exists and others can find it
 * by username.
 */
export async function freshAccount(base: string, prefix: string) {
  const username = `${prefix}${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `${username}@example.test`;
  await post(base, '/v1/auth/signup', { email, password: PASSWORD, username, displayName: prefix });
  await post(base, '/v1/auth/confirm', { email, code: CODE });
  const signedIn = await signInApi(base, email, 'Local test setup');
  await signedIn.api.request('/v1/users/me');
  return { email, username, ...signedIn };
}

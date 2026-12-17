import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({ states: [] as any[], index: 0 }));
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useState: (initial: any) => {
    const index = hooks.index++;
    if (!(index in hooks.states)) hooks.states[index] = typeof initial === 'function' ? initial() : initial;
    return [hooks.states[index], (value: any) => { hooks.states[index] = typeof value === 'function' ? value(hooks.states[index]) : value; }];
  },
  useEffect: vi.fn(),
  useCallback: (fn: unknown) => fn,
}));

import { DeviceVaultSection } from '../src/web/components/sections/DeviceVaultSection';
import { getPasskeyTrust, passkeySignup, registerPasskey, requestVaultUnlock } from '../src/web/lib/auth';
import { clearCachedVaultId, isVaultUnlocked, lockVault } from '../src/web/lib/vault-session';

const email = 'synthetic-vault@example.test';
const bytes = () => new Uint8Array(32).fill(7).buffer;
let account: string;
let verifyFails: boolean;
let workerUnavailable: boolean;
let vaultRegistered: boolean;
let seatFull: boolean;
let returnsPrf: boolean;
let signupPrf: { enabled: boolean } | undefined;
let credentialIds: string[];
let requests: Array<{ url: string; body: string }>;
function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}
function find(node: any, predicate: (node: any) => boolean): any {
  if (Array.isArray(node)) return node.map((n) => find(n, predicate)).find(Boolean);
  if (!node || typeof node !== 'object') return;
  return predicate(node) ? node : find(node.props?.children, predicate);
}
function render() { hooks.index = 0; return DeviceVaultSection({}); }

beforeEach(() => {
  hooks.states = []; hooks.index = 0; account = email; verifyFails = false; returnsPrf = true; requests = [];
  signupPrf = undefined;
  credentialIds = ['BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc'];
  workerUnavailable = false; vaultRegistered = false; seatFull = false;
  vi.stubGlobal('localStorage', storage());
  vi.stubGlobal('sessionStorage', storage());
  localStorage.setItem('ks_token', 'synthetic-session');
  vi.stubGlobal('window', {
    location: { hostname: 'localhost', origin: 'http://localhost:5173' },
    setTimeout: () => 0,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    postMessage: vi.fn(), dispatchEvent: vi.fn(),
  });
  vi.stubGlobal('navigator', { credentials: {
    create: vi.fn(async () => ({
      id: 'synthetic-credential', rawId: bytes(), type: 'public-key',
      response: { attestationObject: bytes(), clientDataJSON: bytes() },
      getClientExtensionResults: () => signupPrf ? { prf: signupPrf } : returnsPrf ? { prf: { results: { first: bytes() } } } : ({}),
    })),
    get: vi.fn(async () => ({
      id: 'synthetic-credential', rawId: bytes(), type: 'public-key',
      response: { authenticatorData: bytes(), clientDataJSON: bytes(), signature: bytes(), userHandle: null },
      getClientExtensionResults: () => returnsPrf ? { prf: { results: { first: bytes() } } } : ({}),
    })),
  } });
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input); requests.push({ url, body: String(init?.body || '') });
    if (seatFull && url.includes('/auth/passkey/register-options')) return Response.json({ code: 'plan_limit', detail: 'One seat' }, { status: 402 });
    if (url.includes('/auth/passkey/register-options') || url.endsWith('/auth/passkey/signup-options')) return Response.json({
      ksUserId: account,
      challenge: 'c3ludGhldGlj', user: { id: btoa(account), name: account, displayName: 'Device Vault' },
      rp: { id: 'localhost', name: 'Synthetic' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    });
    if (url.includes('/auth/passkey/register-verify')) return verifyFails
      ? Response.json({ detail: 'Synthetic registration rejected' }, { status: 400 })
      : Response.json({ credentialId: 'synthetic-credential', name: 'Device Vault' });
    if (url.endsWith('/auth/passkey/signup-verify')) return Response.json({ token: 'synthetic-session', userId: account });
    if (url.includes('/auth/passkey/auth-options')) {
      if (new URL(url).searchParams.get('user_id') !== account) return Response.json({ error: 'wrong account' }, { status: 404 });
      return Response.json({ challenge: 'c3ludGhldGlj', allowCredentials: credentialIds.map(id => ({ id, type: 'public-key' })) });
    }
    if (url.endsWith('/auth/register')) {
      if (workerUnavailable) return Response.json({ error: 'Synthetic outage' }, { status: 503 });
      vaultRegistered = true;
      return Response.json({ ok: true });
    }
    if (url.endsWith('/auth/challenge')) return vaultRegistered
      ? Response.json({ challenge: 'c3ludGhldGlj' })
      : Response.json({ error: 'vault not registered' }, { status: 404 });
    if (url.endsWith('/auth/exchange')) return Response.json({ token: 'synthetic-vault-token', expiresAt: Date.now() + 600000 });
    if (url.includes('/vault/')) return new Response(null, { status: 404 });
    if (url.endsWith('/manage/vault')) return Response.json([]);
    throw new Error('Unexpected mocked request');
  }));
});
afterEach(() => { lockVault(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Device Vault enrollment identity', () => {
  it('creates and enrolls a PRF-enabled signup credential before vault unlock', async () => {
    account = 'pk_synthetic-user';
    await expect(passkeySignup()).resolves.toEqual({ token: 'synthetic-session', userId: account });
    expect(navigator.credentials.create).toHaveBeenCalledWith({
      publicKey: expect.objectContaining({ extensions: { prf: { eval: { first: expect.any(ArrayBuffer) } } } }),
    });
    const signup = requests.findIndex(({ url }) => url.endsWith('/auth/passkey/signup-verify'));
    const worker = requests.findIndex(({ url }) => url.endsWith('/auth/register'));
    expect(signup).toBeGreaterThanOrEqual(0);
    expect(worker).toBeGreaterThan(signup);
    expect(JSON.parse(requests[worker].body)).toMatchObject({
      expectedChallenge: 'c3ludGhldGlj',
      attestation: { id: 'synthetic-credential', clientExtensionResults: { prf: { enabled: true } } },
    });
    const button = find(render(), (node) => node.type === 'button' && JSON.stringify(node.props.children).includes('Unlock vault'));
    await button.props.onClick();
    expect(isVaultUnlocked()).toBe(true);
  });
  it.each([true, false])('finishes vault setup on the signup credential when create has no PRF output (enabled flag: %s)', async (enabled) => {
    account = 'pk_synthetic-user';
    returnsPrf = false;
    if (enabled) signupPrf = { enabled: true };
    await expect(passkeySignup()).resolves.toMatchObject({ userId: account });
    localStorage.setItem('ks_wallet', account);
    expect(getPasskeyTrust()?.userId).toBe(account);
    expect(requests.some(({ url }) => url.endsWith('/auth/register'))).toBe(false);
    const tree = JSON.stringify(render());
    expect(tree).toContain('Finish vault setup');
    expect(tree).not.toContain('Unlock vault');

    returnsPrf = true;
    seatFull = true;
    credentialIds.push('b3RoZXI');
    const button = find(render(), node => node.type === 'button' && node.props.children?.includes('Finish vault setup'));
    await button.props.onClick();
    expect(navigator.credentials.get).toHaveBeenNthCalledWith(1, {
      publicKey: expect.objectContaining({
        allowCredentials: [{ type: 'public-key', id: bytes() }],
        extensions: { prf: { eval: { first: expect.any(ArrayBuffer) } } },
      }),
    });
    expect(isVaultUnlocked()).toBe(true);
    expect(navigator.credentials.create).toHaveBeenCalledTimes(1);
    expect(requests.some(({ url }) => url.includes('/auth/passkey/register-options'))).toBe(false);
  });
  it.each([true, false])('keeps unlock available after choosing a non-PRF passkey on a multi-passkey account (cached vault: %s)', async (cached) => {
    account = 'pk_synthetic-user';
    await passkeySignup();
    if (!cached) clearCachedVaultId();
    credentialIds.push('b3RoZXI');
    const button = (label: string) => find(render(), node => node.type === 'button' && JSON.stringify(node.props.children).includes(label));

    returnsPrf = false;
    await button('Unlock vault').props.onClick();
    expect(JSON.stringify(render())).toContain('did not return a vault key');
    if (cached) expect(button('Enroll passkey')).toBeUndefined();
    else expect(button('Enroll passkey')).toBeDefined();

    returnsPrf = true;
    await button('Unlock vault').props.onClick();
    expect(isVaultUnlocked()).toBe(true);
    button('Lock').props.onClick();
    expect(button('Unlock vault')).toBeDefined();
  });
  it('offers both actions after probing a sign-in-only account with multiple credentials', async () => {
    localStorage.setItem('ks_passkey_user', email);
    credentialIds.push('b3RoZXI');
    returnsPrf = false;
    const button = (label: string) => find(render(), node => node.type === 'button' && JSON.stringify(node.props.children).includes(label));
    await button('Unlock vault').props.onClick();
    expect(button('Unlock vault')).toBeDefined();
    expect(button('Enroll passkey')).toBeDefined();
  });
  it('resumes deferred signup with the original credential and no second seat', async () => {
    account = 'pk_synthetic-user';
    workerUnavailable = true;
    await passkeySignup();
    localStorage.setItem('ks_wallet', account);
    const pending = JSON.parse(localStorage.getItem('ks_pending_vault_enrollment:' + account)!);
    expect(Object.keys(pending).sort()).toEqual(['attestation', 'challenge']);
    expect(Object.keys(pending.attestation).sort()).toEqual(['id', 'rawId', 'response', 'type']);
    workerUnavailable = false;
    seatFull = true;
    const button = find(render(), node => node.type === 'button' && node.props.children?.includes('Finish vault setup'));
    await button.props.onClick();
    expect(isVaultUnlocked()).toBe(true);
    expect(navigator.credentials.create).toHaveBeenCalledTimes(1);
    expect(requests.some(({ url }) => url.includes('/auth/passkey/register-options'))).toBe(false);
    expect(localStorage.getItem('ks_pending_vault_enrollment:' + account)).toBeNull();
  });
  it('only offers unlock and explains a full seat without saved recovery material', async () => {
    account = 'pk_synthetic-user';
    returnsPrf = false;
    await passkeySignup();
    localStorage.removeItem('ks_pending_vault_enrollment:' + account);
    seatFull = true;
    const button = (label: string) => find(render(), node => node.type === 'button' && JSON.stringify(node.props.children).includes(label));
    await button('Enroll passkey').props.onClick();
    expect(JSON.stringify(render())).toContain('no free personal passkey seat');
    expect(button('Unlock vault')).toBeDefined();
    expect(button('Enroll passkey')).toBeUndefined();
    expect(navigator.credentials.create).toHaveBeenCalledTimes(1);
  });
  it.each([null, email])('enrolls and unlocks the server email identity with local wallet=%s', async (wallet) => {
    if (wallet) localStorage.setItem('ks_wallet', wallet);
    const button = find(render(), (node) => node.type === 'button' && JSON.stringify(node.props.children).includes('Enroll passkey'));
    await button.props.onClick();
    expect(requests.some(({ url }) => url.includes('/auth/passkey/register-verify'))).toBe(true);
    expect(requests.some(({ url }) => url.endsWith('/auth/register'))).toBe(true);
    expect(JSON.stringify(render())).not.toContain('No passkey registered on this device');
    expect(isVaultUnlocked()).toBe(true);
    expect(getPasskeyTrust()?.userId).toBe(email);
    expect(JSON.stringify(render())).toContain('Vault unlocked');
    expect(JSON.stringify(render())).not.toContain('No passkey registered on this device');
    expect(requests.some(({ url }) => url.includes('/auth/passkey/auth-options') && new URL(url).searchParams.get('user_id') === email)).toBe(true);
  });
  it('still enrolls wallet accounts', async () => {
    account = 'synthetic-wallet';
    localStorage.setItem('ks_wallet', account);
    await registerPasskey('Device Vault');
    await requestVaultUnlock();
    expect(isVaultUnlocked()).toBe(true);
    expect(getPasskeyTrust()?.userId).toBe(account);
  });
  it('does not treat email login alone as passkey enrollment', () => {
    localStorage.setItem('ks_wallet', email);
    expect(getPasskeyTrust()).toBeNull();
    expect(isVaultUnlocked()).toBe(false);
  });
  it('does not trust or unlock an email account when registration verification fails', async () => {
    localStorage.setItem('ks_wallet', email); verifyFails = true;
    const button = find(render(), (node) => node.type === 'button' && JSON.stringify(node.props.children).includes('Enroll passkey'));
    await button.props.onClick();
    expect(getPasskeyTrust()).toBeNull();
    expect(isVaultUnlocked()).toBe(false);
    expect(requests.some(({ url }) => url.endsWith('/auth/register') || url.endsWith('/auth/exchange'))).toBe(false);
    expect(JSON.stringify(render())).toContain('Synthetic registration rejected');
  });
});

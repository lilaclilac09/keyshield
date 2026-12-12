/**
 * KeyShield auth — localStorage session, API fetch, wallet/passkey login.
 *
 * Path A wiring: passkey ceremonies request the WebAuthn PRF extension and
 * pipe the output into vault-session for client-side AES-GCM. The Python
 * backend continues to issue the bearer session (identity); the Cloudflare
 * Worker handles vault storage (zero-knowledge).
 */

import { prfSalt } from './sync-auth';
import { assertSafeRequest } from './secret-guard';
import {
  enrollVault,
  unlockVault,
  getCfChallenge,
  getCfChallengeForVaultId,
  getCachedVaultId,
  clearCachedVaultId,
  lockVault,
  getDecryptedKey,
  invalidateApprovalSnapshot,
  requireVaultSyncUrl,
  VaultNotRegisteredError,
} from './vault-session';
import { clearExtensionVaultKey, syncExtensionVaultKey } from './vault-key';
import {
  isLocalhostUrl,
  PROD_API_BASE,
  usePublicControlPlaneFallback,
} from './host-deploy';
import { mergeSessionSides, parseExtensionSession } from './ext-session';
import { readApiErrorMessage, resolvePasskeyUserId } from './passkey-id';
import {
  AUTH_METHOD_KEY,
  SESSION_SCOPE_KEY,
  isEmailAccountId,
  readTokenScope,
  type AuthMethod,
  type SessionScope,
} from './session-scope';

export { readTokenScope, isEmailAccountId };
export type { AuthMethod, SessionScope };

export const API_BASE: string = (() => {
  // vite's `define` replaces this literal string with the build-time value.
  // The destructure-into-local-var pattern would NOT be replaced — vite
  // only does textual substitution of the exact `process.env.KEYSHIELD_API_URL`.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  const fromBuild =
    typeof process !== 'undefined' && process.env.KEYSHIELD_API_URL
      ? process.env.KEYSHIELD_API_URL
      : '';

  if (typeof window !== 'undefined') {
    const desktopApi = window.keyshieldDesktop?.apiBase?.trim();
    if (desktopApi) return desktopApi.replace(/\/$/, '');
    const host = window.location.hostname;
    // Hosted dashboard but bundle still has localhost API → public control plane.
    if (usePublicControlPlaneFallback(host, fromBuild)) {
      return PROD_API_BASE;
    }
    if (host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0') {
      // Vite bakes KEYSHIELD_API_URL into the bundle. If it points at prod while you
      // open the dashboard on localhost, fetch() hits a dead or blocked API and
      // wallet login shows "API unreachable at https://api.ks..." — use a local
      // control plane by default; only honor build-time URL when it is still local
      // (custom port / 127.0.0.1).
      if (fromBuild && isLocalhostUrl(fromBuild)) return fromBuild;
      return 'http://127.0.0.1:8001';
    }
    if (fromBuild && !isLocalhostUrl(fromBuild)) {
      return fromBuild;
    }
    return PROD_API_BASE;
  }

  return fromBuild || 'http://127.0.0.1:8001';
})();

/** Same idea as vault-session's describeNetError — dead API in dev yields a
 *  useless "Failed to fetch" / TypeError; point people at uvicorn + port. */
function describeApiNetError(e: unknown, hint: string): Error {
  const msg = e instanceof Error ? e.message : String(e);
  if (e instanceof TypeError || /fetch|network/i.test(msg)) {
    return new Error(
      `API unreachable at ${API_BASE} (${hint}). ` +
      'From the repo root:  python3 -m uvicorn src.backend.app:app --host 127.0.0.1 --port 8001  ' +
      '(or  npm run dev:api)',
    );
  }
  return e instanceof Error ? e : new Error(msg);
}

/** Thrown when navigator.credentials.create() hits InvalidStateError: the
 *  authenticator already has a credential registered for this user/RP. The
 *  UI should route the user into the unlock flow instead of retrying. */
export class PasskeyAlreadyEnrolledError extends Error {
  constructor() {
    super('A passkey is already enrolled for this account on this device — tap to unlock instead of enrolling again.');
    this.name = 'PasskeyAlreadyEnrolledError';
  }
}

export class PasskeySeatLimitError extends Error {}

const TOKEN_KEY = 'ks_token';
const WALLET_KEY = 'ks_wallet';
const PASSKEY_USER = 'ks_passkey_user';
const PASSKEY_PP = 'ks_passkey_pp';
const PASSKEY_VAULT_SETUP_USER = 'ks_passkey_vault_setup_user';
const PENDING_VAULT_ENROLLMENT = 'ks_pending_vault_enrollment:';

interface PendingVaultEnrollment {
  attestation: {
    id: string;
    rawId: string;
    type: string;
    response: { attestationObject: string; clientDataJSON: string };
  };
  challenge: string;
}

function pendingVaultEnrollment(userId: string): PendingVaultEnrollment | null {
  try {
    const raw = localStorage.getItem(PENDING_VAULT_ENROLLMENT + userId);
    return raw ? JSON.parse(raw) as PendingVaultEnrollment : null;
  } catch {
    return null;
  }
}

function rememberPendingVaultEnrollment(userId: string, enrollment: PendingVaultEnrollment): void {
  try { localStorage.setItem(PENDING_VAULT_ENROLLMENT + userId, JSON.stringify(enrollment)); } catch { /* storage unavailable */ }
}

function clearPendingVaultEnrollment(userId: string): void {
  localStorage.removeItem(PENDING_VAULT_ENROLLMENT + userId);
}

// ── Token management ──────────────────────────────────────────────────────

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string): void {
  if (getToken() !== token) invalidateApprovalSnapshot();
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(SESSION_SCOPE_KEY, readTokenScope(token));
  pushTokenToExtension(token);
  syncExtensionVaultKey();
}

export function getSessionScope(): SessionScope {
  const stored = localStorage.getItem(SESSION_SCOPE_KEY);
  if (stored === 'proxy' || stored === 'owner') return stored;
  return readTokenScope(getToken());
}

export function isProxySession(): boolean {
  return getSessionScope() === 'proxy';
}

export function setAuthMethod(method: AuthMethod): void {
  localStorage.setItem(AUTH_METHOD_KEY, method);
}

export function getAuthMethod(): AuthMethod | null {
  const raw = localStorage.getItem(AUTH_METHOD_KEY);
  if (
    raw === 'password' ||
    raw === 'google' ||
    raw === 'passkey' ||
    raw === 'wallet' ||
    raw === 'agent' ||
    raw === 'demo' ||
    raw === 'token'
  ) {
    return raw;
  }
  if (isProxySession()) return 'agent';
  if (isEmailAccountId(getWalletAddress())) return 'password';
  return null;
}

export function clearAuth(): void {
  invalidateApprovalSnapshot();
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(WALLET_KEY);
  localStorage.removeItem(SESSION_SCOPE_KEY);
  localStorage.removeItem(AUTH_METHOD_KEY);
  clearTokenInExtension();
  clearExtensionVaultKey();
  lockVault();
  clearCachedVaultId();
}

export function isAuthenticated(): boolean {
  return !!getToken();
}

export function getWalletAddress(): string | null {
  return localStorage.getItem(WALLET_KEY);
}

export function setWalletAddress(addr: string, opts?: { seedPasskey?: boolean }): void {
  if (getWalletAddress() !== addr) invalidateApprovalSnapshot();
  localStorage.setItem(WALLET_KEY, addr);
  // Seed Face ID id for wallets / passkey ids only — never a Gmail address.
  const seed = opts?.seedPasskey ?? !isEmailAccountId(addr);
  if (seed && addr && !isEmailAccountId(addr) && !localStorage.getItem(PASSKEY_USER)) {
    localStorage.setItem(PASSKEY_USER, addr);
  }
}

// ── Auth state events ─────────────────────────────────────────────────────

export function notifyAuthChanged(): void {
  window.dispatchEvent(new CustomEvent('ks-auth-changed'));
}

// ── Extension bridge ──────────────────────────────────────────────────────

const EXTENSION_IDS: string[] = [];

function getExtensionId(): string | null {
  const override = localStorage.getItem('ks_ext_id');
  if (override) return override;
  return EXTENSION_IDS[0] ?? null;
}

function hasChromeRuntime(): boolean {
  if (typeof window === 'undefined') {
    return typeof chrome !== 'undefined' && !!chrome.runtime?.sendMessage;
  }
  const w = window as any;
  return !!(w.browser?.runtime?.sendMessage || w.chrome?.runtime?.sendMessage);
}

function postExtMessage(payload: Record<string, unknown>): void {
  if (typeof window === 'undefined') return;
  try { window.postMessage({ __ks_ext_message: payload }, window.location.origin); } catch { /* noop */ }
}

export function pushTokenToExtension(token: string): void {
  const payload = { type: 'KS_TOKEN_REGISTER', token, user: getWalletAddress() ?? '' };
  postExtMessage(payload);
  if (!hasChromeRuntime()) return;
  const id = getExtensionId();
  if (!id) return;
  const runtime = (typeof window !== 'undefined' && ((window as any).browser?.runtime || (window as any).chrome?.runtime))
    || (typeof chrome !== 'undefined' ? chrome.runtime : null);
  try {
    runtime.sendMessage(id, payload, () => { /* ignore */ });
  } catch { /* silent */ }
}

export function clearTokenInExtension(): void {
  const payload = { type: 'KS_TOKEN_CLEAR' };
  postExtMessage(payload);
  if (!hasChromeRuntime()) return;
  const id = getExtensionId();
  if (!id) return;
  const runtime = (typeof window !== 'undefined' && ((window as any).browser?.runtime || (window as any).chrome?.runtime))
    || (typeof chrome !== 'undefined' ? chrome.runtime : null);
  try {
    runtime.sendMessage(id, payload, () => {});
  } catch { /* silent */ }
}

export async function pingExtension(): Promise<{ installed: boolean; hasToken: boolean }> {
  if (!hasChromeRuntime()) return { installed: false, hasToken: false };
  const id = getExtensionId();
  if (!id) return { installed: false, hasToken: false };
  const runtime = (typeof window !== 'undefined' && ((window as any).browser?.runtime || (window as any).chrome?.runtime))
    || (typeof chrome !== 'undefined' ? chrome.runtime : null);
  return new Promise(resolve => {
    if (!runtime?.sendMessage) {
      resolve({ installed: false, hasToken: false });
      return;
    }
    try {
      runtime.sendMessage(id, { type: 'KS_PING' }, (resp: any) => {
        const lastError = runtime.lastError || (typeof chrome !== 'undefined' && chrome.runtime.lastError);
        if (lastError) {
          resolve({ installed: false, hasToken: false });
        } else {
          resolve({ installed: true, hasToken: !!resp?.hasToken });
        }
      });
    } catch {
      resolve({ installed: false, hasToken: false });
    }
  });
}

function applyMergedExtensionSession(incoming: { token: string; user: string | null }): void {
  const merged = mergeSessionSides({
    pageToken: getToken(),
    pageUser: getWalletAddress(),
    extensionToken: incoming.token,
    extensionUser: incoming.user,
  });
  if (!merged) return;
  if (merged.applyToPage) {
    if (merged.user) setWalletAddress(merged.user);
    setToken(merged.token);
    notifyAuthChanged();
    return;
  }
  if (merged.pushToExtension) {
    pushTokenToExtension(merged.token);
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || typeof event.data !== 'object') return;
    const data = event.data as { __ks_ext_announce?: unknown };
    if (typeof data.__ks_ext_announce === 'string') {
      try { localStorage.setItem('ks_ext_id', data.__ks_ext_announce); } catch { /* noop */ }
      const token = getToken();
      if (token) pushTokenToExtension(token);
    }
    const incoming = parseExtensionSession(data);
    if (incoming) applyMergedExtensionSession(incoming);
  });
  try { window.postMessage({ __ks_ext_request: true }, window.location.origin); } catch { /* noop */ }
  try { window.postMessage({ __ks_ext_request_session: true }, window.location.origin); } catch { /* noop */ }
}

// ── Authenticated fetch ───────────────────────────────────────────────────

export async function apiFetch(path: string, options: RequestInit = {}): Promise<Response> {
  const token = getToken();
  const headers = new Headers(options.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  headers.set('Content-Type', 'application/json');
  assertSafeRequest(`${API_BASE}${path}`, { ...options, headers });
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, { ...options, headers });
  } catch (e) {
    throw describeApiNetError(e, path);
  }
  // Only drop the session when THIS request presented a bearer token that
  // the server rejected. A late 401 from a pre-login /manage/vault probe
  // must not wipe a token Start demo just wrote (React Strict Mode +
  // useVaults both fire that GET on the auth screen).
  if (res.status === 401 && token && getToken() === token && !path.startsWith('/auth/')) {
    // Drop the stale session only. Keep ks_passkey_user so Face ID
    // still works after a tab jump or a leftover extension token.
    clearAuth();
    notifyAuthChanged();
  }
  return res;
}

/**
 * Path A proxy call — pulls the upstream key out of the unlocked vault and
 * sends it in `X-Upstream-API-Key` per request. Server uses it for one
 * upstream HTTP call and discards. Vault must be unlocked first.
 */
export async function proxyFetch(
  upstream: string,
  path: string,
  options: RequestInit = {},
): Promise<Response> {
  const apiKey = getDecryptedKey(upstream);
  if (!apiKey) throw new Error(`Vault locked or no key for "${upstream}"`);
  const headers = new Headers(options.headers);
  const token = getToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  headers.set('Content-Type', 'application/json');
  headers.set('X-Upstream-API-Key', apiKey);
  assertSafeRequest(`${API_BASE}/proxy/${upstream}/${path.replace(/^\//, '')}`, { ...options, headers });
  try {
    return await fetch(
      `${API_BASE}/proxy/${upstream}/${path.replace(/^\//, '')}`,
      { ...options, headers },
    );
  } catch (e) {
    throw describeApiNetError(e, `/proxy/${upstream}`);
  }
}

/** Server vault (`/manage/store`) — no Device Vault unlock required. */
export async function vproxyFetch(
  upstream: string,
  path: string,
  options: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(options.headers);
  const token = getToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  headers.set('Content-Type', 'application/json');
  try {
    return await fetch(
      `${API_BASE}/vproxy/${upstream}/${path.replace(/^\//, '')}`,
      { ...options, headers },
    );
  } catch (e) {
    throw describeApiNetError(e, `/vproxy/${upstream}`);
  }
}

export async function startDemoSession(): Promise<{
  token: string;
  userId: string;
  demo: boolean;
  agent?: { pubkey_b58: string; name: string };
  model?: string;
  upstream?: string;
}> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/auth/demo-session`, { method: 'POST' });
  } catch (e) {
    throw describeApiNetError(e, '/auth/demo-session');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Demo login failed' }));
    throw new Error((err as { error?: string; detail?: string }).error
      ?? (err as { detail?: string }).detail
      ?? 'Demo login failed');
  }
  return res.json();
}

// ── Wallet challenge/login ────────────────────────────────────────────────

export async function fetchChallenge(): Promise<{ challenge: string; nonce: string }> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/auth/wallet-challenge`);
  } catch (e) {
    throw describeApiNetError(e, '/auth/wallet-challenge');
  }
  if (!res.ok) throw new Error('Failed to fetch challenge');
  return res.json();
}

export async function walletLogin(
  walletAddress: string,
  signatureBytes: Uint8Array,
  challenge: string,
  passphrase: string,
): Promise<{ token: string; userId: string }> {
  const signature = btoa(String.fromCharCode(...signatureBytes));
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/auth/wallet-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ walletAddress, signature, challenge, passphrase }),
    });
  } catch (e) {
    throw describeApiNetError(e, '/auth/wallet-login');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Login failed' }));
    throw new Error((err as { detail: string }).detail ?? 'Login failed');
  }
  return res.json();
}

function emailOrUserPayload(id: string, password: string): Record<string, string> {
  return id.includes('@')
    ? { email: id.toLowerCase(), password }
    : { userId: id, password };
}

export async function passwordLogin(
  userId: string,
  password: string,
): Promise<{ token: string; userId: string; registered?: boolean }> {
  const id = userId.trim();
  if (!id || !password) {
    throw new Error('Email and password required');
  }
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(emailOrUserPayload(id, password)),
    });
  } catch (e) {
    throw describeApiNetError(e, '/auth/login');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(readApiErrorMessage(err, 'Email sign-in failed'));
  }
  const body = await res.json() as { token?: string; userId?: string; registered?: boolean };
  if (!body.token) throw new Error('Email sign-in failed');
  return { token: body.token, userId: body.userId || id, registered: body.registered };
}

export async function passwordSignup(
  email: string,
  password: string,
): Promise<{ token: string; userId: string; registered?: boolean }> {
  const id = email.trim();
  if (!id || !password) {
    throw new Error('Email and password required');
  }
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: id.toLowerCase(), password }),
    });
  } catch (e) {
    throw describeApiNetError(e, '/auth/signup');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(readApiErrorMessage(err, 'Email signup failed'));
  }
  const body = await res.json() as { token?: string; userId?: string; registered?: boolean };
  if (!body.token) throw new Error('Email signup failed');
  return { token: body.token, userId: body.userId || id.toLowerCase(), registered: body.registered };
}

export type GoogleAuthStatus = {
  enabled: boolean;
  detail: string;
  env?: Record<string, boolean>;
  aliases?: string[];
  missing?: string[];
};

export class GoogleNotConfiguredError extends Error {
  readonly code = 'GOOGLE_NOT_CONFIGURED';
  constructor() {
    super('GOOGLE_NOT_CONFIGURED');
    this.name = 'GoogleNotConfiguredError';
  }
}

export function isGoogleNotConfigured(err: unknown): boolean {
  if (err instanceof GoogleNotConfiguredError) return true;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /GOOGLE_NOT_CONFIGURED/i.test(msg);
}

export async function googleAuthStatus(): Promise<GoogleAuthStatus> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/auth/google/status`);
  } catch (e) {
    throw describeApiNetError(e, '/auth/google/status');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(readApiErrorMessage(err, 'Could not check Google sign-in'));
  }
  const body = await res.json() as GoogleAuthStatus;
  return {
    enabled: Boolean(body.enabled),
    detail: body.enabled ? (body.detail || '') : '',
    env: body.env,
    aliases: body.aliases,
    missing: body.missing,
  };
}

export async function startGoogleAuth(desktop: boolean): Promise<{ url: string; state: string }> {
  const qs = new URLSearchParams({ json: '1' });
  if (desktop) qs.set('desktop', '1');
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/auth/google/start?${qs.toString()}`);
  } catch (e) {
    throw describeApiNetError(e, '/auth/google/start');
  }
  const body = await res.json().catch(() => ({})) as {
    url?: string; state?: string; detail?: string; error?: string; enabled?: boolean;
  };
  if (!res.ok) {
    if (res.status === 503 || body.enabled === false) {
      throw new GoogleNotConfiguredError();
    }
    throw new Error(readApiErrorMessage(body, 'Google sign-in failed'));
  }
  if (!body.url || !body.state) throw new Error('Google sign-in did not return a URL');
  return { url: body.url, state: body.state };
}

export async function pollGoogleAuth(state: string): Promise<
  { pending: true } | { pending?: false; token: string; userId: string; registered?: boolean }
> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/auth/google/poll?state=${encodeURIComponent(state)}`);
  } catch (e) {
    throw describeApiNetError(e, '/auth/google/poll');
  }
  const body = await res.json().catch(() => ({})) as {
    pending?: boolean; token?: string; userId?: string; registered?: boolean; detail?: string; error?: string;
  };
  if (res.status === 202 || body.pending) return { pending: true };
  if (!res.ok) throw new Error(readApiErrorMessage(body, 'Google sign-in timed out'));
  if (!body.token) throw new Error('Google sign-in did not return a session');
  return { token: body.token, userId: body.userId || '', registered: body.registered };
}

export async function exchangeGoogleTicket(ticket: string): Promise<{ token: string; userId: string }> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/auth/google/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }),
    });
  } catch (e) {
    throw describeApiNetError(e, '/auth/google/exchange');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(readApiErrorMessage(err, 'Google sign-in ticket expired'));
  }
  const body = await res.json() as { token?: string; userId?: string };
  if (!body.token) throw new Error('Google sign-in failed');
  return { token: body.token, userId: body.userId || '' };
}

export async function agentSelfRegister(name: string, pubkeyB58: string): Promise<{
  id: number; name: string; owner: string; pubkeyB58: string;
}> {
  const agentName = name.trim();
  const pub = pubkeyB58.trim();
  if (!agentName || !pub) throw new Error('Agent name and public key required');
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/auth/agent-register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: agentName, pubkeyB58: pub }),
    });
  } catch (e) {
    throw describeApiNetError(e, '/auth/agent-register');
  }
  const body = await res.json().catch(() => ({})) as {
    id?: number; name?: string; owner?: string; pubkeyB58?: string; error?: string; detail?: string;
  };
  if (!res.ok) throw new Error(readApiErrorMessage(body, 'Agent registration failed'));
  return {
    id: Number(body.id),
    name: body.name || agentName,
    owner: body.owner || pub,
    pubkeyB58: body.pubkeyB58 || pub,
  };
}

export async function agentChallengeLogin(pubkeyB58: string, signatureB64: string, challenge: string, nonce: string): Promise<{
  token: string; scope?: string;
}> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/auth/agent-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pubkeyB58, signature: signatureB64, challenge, nonce }),
    });
  } catch (e) {
    throw describeApiNetError(e, '/auth/agent-login');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(readApiErrorMessage(err, 'Agent login failed'));
  }
  const body = await res.json() as { token?: string; scope?: string };
  if (!body.token) throw new Error('Agent login failed');
  return { token: body.token, scope: body.scope };
}

export async function fetchAgentChallenge(): Promise<{ challenge: string; nonce: string }> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/auth/agent-challenge`, { method: 'POST' });
  } catch (e) {
    throw describeApiNetError(e, '/auth/agent-challenge');
  }
  if (!res.ok) throw new Error('Failed to fetch agent challenge');
  return res.json();
}

// ── Passkey helpers ───────────────────────────────────────────────────────

/** Mark this device as passkey-trusted. userId is non-secret → localStorage.
 *  passphrase is secret → sessionStorage (cleared on tab close, never persisted). */
export function setPasskeyTrust(userId: string, passphrase: string): void {
  if (localStorage.getItem(PASSKEY_USER) !== userId) invalidateApprovalSnapshot();
  localStorage.setItem(PASSKEY_USER, userId);
  sessionStorage.setItem(PASSKEY_PP, passphrase);
}

export function getPasskeyTrust(): { userId: string; passphrase: string } | null {
  const u = localStorage.getItem(PASSKEY_USER)?.trim() || resolvePasskeyUserId({
    wallet: localStorage.getItem(WALLET_KEY),
  });
  if (!u) return null;
  // Migration: if passphrase was previously stored in localStorage (pre-P0 fix),
  // move it to sessionStorage and remove from localStorage on first access.
  const legacy = localStorage.getItem(PASSKEY_PP);
  if (legacy) {
    sessionStorage.setItem(PASSKEY_PP, legacy);
    localStorage.removeItem(PASSKEY_PP);
  }
  const p = sessionStorage.getItem(PASSKEY_PP);
  // p may be null (sessionStorage cleared on tab close) or '' (empty passphrase).
  // Return trust as long as userId is known — passphrase defaults to empty string.
  if (!localStorage.getItem(PASSKEY_USER)) {
    invalidateApprovalSnapshot();
    localStorage.setItem(PASSKEY_USER, u);
  }
  return { userId: u, passphrase: p ?? '' };
}

export function clearPasskeyTrust(): void {
  invalidateApprovalSnapshot();
  localStorage.removeItem(PASSKEY_USER);
  localStorage.removeItem(PASSKEY_PP);
  sessionStorage.removeItem(PASSKEY_PP);
}

export async function passkeyLogin(): Promise<{ token: string; userId: string }> {
  const trust = getPasskeyTrust();
  const userId = trust?.userId
    ?? resolvePasskeyUserId({
      passkeyUser: localStorage.getItem(PASSKEY_USER),
      wallet: localStorage.getItem(WALLET_KEY),
    });
  if (!userId) throw new Error('No passkey registered on this device');
  const passphrase = trust?.passphrase ?? sessionStorage.getItem(PASSKEY_PP) ?? '';
  if (localStorage.getItem(PASSKEY_USER) !== userId) invalidateApprovalSnapshot();
  localStorage.setItem(PASSKEY_USER, userId);

  let optsRes: Response;
  try {
    optsRes = await fetch(
      `${API_BASE}/auth/passkey/auth-options?user_id=${encodeURIComponent(userId)}`,
    );
  } catch (e) {
    throw describeApiNetError(e, '/auth/passkey/auth-options');
  }
  if (!optsRes.ok) {
    const err = await optsRes.json().catch(() => ({}));
    throw new Error(readApiErrorMessage(err, 'Failed to fetch passkey options'));
  }
  const opts = await optsRes.json();

  opts.challenge = _b64urlToBuffer(opts.challenge);
  if (opts.allowCredentials) {
    opts.allowCredentials = opts.allowCredentials.map((c: { id: string }) => ({
      ...c, id: _b64urlToBuffer(c.id),
    }));
  }

  // Path A: ask the authenticator for a PRF output we can derive vault keys from.
  const salt = await prfSalt();
  opts.extensions = { ...(opts.extensions ?? {}), prf: { eval: { first: salt } } };

  let credential: PublicKeyCredential | null;
  try {
    credential = await navigator.credentials.get({ publicKey: opts }) as PublicKeyCredential | null;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(readApiErrorMessage({ error: msg }, msg || 'Passkey authentication cancelled'));
  }
  if (!credential) throw new Error('Passkey authentication cancelled');

  const resp = credential.response as AuthenticatorAssertionResponse;
  const credPayload = {
    id: credential.id,
    rawId: _bufferToB64url(credential.rawId),
    type: credential.type,
    response: {
      authenticatorData: _bufferToB64url(resp.authenticatorData),
      clientDataJSON: _bufferToB64url(resp.clientDataJSON),
      signature: _bufferToB64url(resp.signature),
      userHandle: resp.userHandle ? _bufferToB64url(resp.userHandle) : null,
    },
  };

  let verRes: Response;
  try {
    verRes = await fetch(
      `${API_BASE}/auth/passkey/auth-verify?user_id=${encodeURIComponent(userId)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credential: credPayload, passphrase }),
      },
    );
  } catch (e) {
    throw describeApiNetError(e, '/auth/passkey/auth-verify');
  }
  if (!verRes.ok) {
    const err = await verRes.json().catch(() => ({ detail: 'Passkey login failed' }));
    throw new Error(readApiErrorMessage(err, 'Passkey login failed'));
  }
  return verRes.json();
}

/**
 * Passkey-first signup for brand-new users (no wallet, no session).
 * The server mints a fresh random user id; this device remembers it so the
 * normal "Sign In as …" passkey button works next time.
 */
export async function passkeySignup(name = 'Passkey'): Promise<{ token: string; userId: string }> {
  let optsRes: Response;
  try {
    optsRes = await fetch(`${API_BASE}/auth/passkey/signup-options`);
  } catch (e) {
    throw describeApiNetError(e, '/auth/passkey/signup-options');
  }
  if (!optsRes.ok) {
    const err = await optsRes.json().catch(() => ({}));
    throw new Error(readApiErrorMessage(err, 'Failed to start passkey signup'));
  }
  const opts = await optsRes.json();
  const userId: string = opts.ksUserId;
  const challenge: string = opts.challenge;
  delete opts.ksUserId;
  opts.challenge = _b64urlToBuffer(opts.challenge);
  opts.user.id = _b64urlToBuffer(opts.user.id);
  opts.excludeCredentials = [];
  const salt = await prfSalt();
  opts.extensions = { ...(opts.extensions ?? {}), prf: { eval: { first: salt } } };
  const credential = await navigator.credentials.create({ publicKey: opts }) as PublicKeyCredential | null;
  if (!credential) throw new Error('Passkey creation cancelled');
  const response = credential.response as AuthenticatorAttestationResponse;
  const attestation = {
    id: credential.id,
    rawId: _bufferToB64url(credential.rawId),
    type: credential.type,
    response: {
      attestationObject: _bufferToB64url(response.attestationObject),
      clientDataJSON: _bufferToB64url(response.clientDataJSON),
    },
  };
  let verRes: Response;
  try {
    verRes = await fetch(`${API_BASE}/auth/passkey/signup-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId,
        name,
        credential: attestation,
      }),
    });
  } catch (e) {
    throw describeApiNetError(e, '/auth/passkey/signup-verify');
  }
  if (!verRes.ok) {
    const err = await verRes.json().catch(() => ({}));
    throw new Error(readApiErrorMessage(err, 'Passkey signup failed'));
  }
  const out = await verRes.json();
  if (localStorage.getItem(PASSKEY_USER) !== out.userId) {
    invalidateApprovalSnapshot();
    clearCachedVaultId();
  }
  localStorage.setItem(PASSKEY_USER, out.userId);
  const ext = credential.getClientExtensionResults() as { prf?: { results?: { first?: ArrayBuffer } } };
  if (ext.prf?.results?.first) {
    rememberPendingVaultEnrollment(out.userId, { attestation, challenge });
  }
  const setup = await enrollPasskeyVault(ext.prf?.results?.first, attestation, challenge);
  if (setup.vaultEnrolled) clearPendingVaultEnrollment(out.userId);
  if (!setup.vaultEnrolled) localStorage.setItem(PASSKEY_VAULT_SETUP_USER, out.userId);
  return { token: out.token, userId: out.userId };
}

export function needsVaultPasskeyEnrollment(userId: string): boolean {
  return localStorage.getItem(PASSKEY_VAULT_SETUP_USER) === userId;
}

export class VaultPasskeySetupError extends Error {}

function vaultPasskeyPrfError(canRetryUnlock: boolean): Error {
  const message = 'This passkey did not return a vault key. Try the passkey you used for Device Vault.';
  return canRetryUnlock ? new Error(message) : new VaultPasskeySetupError(message + ' If you haven’t set up Device Vault, enroll a compatible passkey.');
}

export function hasPendingVaultEnrollment(userId: string): boolean {
  return pendingVaultEnrollment(userId) !== null;
}

async function enrollPasskeyVault(prfOutput: ArrayBuffer | undefined, attestation: object, challenge: string) {
  if (!prfOutput) {
    return {
      vaultEnrolled: false,
      vaultWarning: 'Passkey saved for sign-in. Device Vault needs a PRF-capable authenticator (Chrome/Safari platform passkey).',
    };
  }
  try {
    await enrollVault(prfOutput, { ...attestation, clientExtensionResults: { prf: { enabled: true } } }, challenge);
    return { vaultEnrolled: true };
  } catch (e) {
    const detail = e instanceof Error ? e.message : 'vault enroll failed';
    return {
      vaultEnrolled: false,
      vaultWarning: `Passkey saved for sign-in. Device Vault enroll deferred: ${detail}`,
    };
  }
}

export async function registerPasskey(
  name: string,
  deviceLevel: 'personal' | 'companion' | 'runtime' = 'personal',
): Promise<{ credentialId: string; name: string; vaultEnrolled?: boolean; vaultWarning?: string }> {
  const optsRes = await apiFetch(
    `/auth/passkey/register-options?device_level=${encodeURIComponent(deviceLevel)}`,
  );
  if (!optsRes.ok) {
    const err = await optsRes.json().catch(() => ({}));
    const message = readApiErrorMessage(err, 'Failed to get registration options');
    if (optsRes.status === 402 && err.code === 'plan_limit') throw new PasskeySeatLimitError(message);
    throw new Error(message);
  }
  const opts = await optsRes.json();

  // Why: WebAuthn challenge from Python is base64url ASCII; CF Worker's
  // expectedChallenge needs the same string verbatim so the assertion
  // verifies on both sides.
  const challengeB64url: string = opts.challenge;

  opts.challenge = _b64urlToBuffer(opts.challenge);
  opts.user.id = _b64urlToBuffer(opts.user.id);
  if (opts.excludeCredentials) {
    opts.excludeCredentials = opts.excludeCredentials.map((c: { id: string }) => ({
      ...c, id: _b64urlToBuffer(c.id),
    }));
  }

  // Path A: PRF extension. The salt MUST match what unlock uses, otherwise
  // the master key derived later won't decrypt this device's vault.
  const salt = await prfSalt();
  opts.extensions = { ...(opts.extensions ?? {}), prf: { eval: { first: salt } } };

  let credential: PublicKeyCredential;
  try {
    credential = await navigator.credentials.create({ publicKey: opts }) as PublicKeyCredential;
  } catch (e) {
    if (e instanceof DOMException && e.name === 'InvalidStateError') {
      // Authenticator already has a credential for this user/RP — the caller
      // should switch to the unlock flow instead of enrolling a duplicate.
      throw new PasskeyAlreadyEnrolledError();
    }
    throw e;
  }
  if (!credential) throw new Error('Passkey creation cancelled');

  const response = credential.response as AuthenticatorAttestationResponse;
  const credPayload = {
    id: credential.id,
    rawId: _bufferToB64url(credential.rawId),
    type: credential.type,
    response: {
      attestationObject: _bufferToB64url(response.attestationObject),
      clientDataJSON: _bufferToB64url(response.clientDataJSON),
    },
  };

  const verRes = await apiFetch('/auth/passkey/register-verify', {
    method: 'POST',
    body: JSON.stringify({ credential: credPayload, name, device_level: deviceLevel }),
  });
  if (!verRes.ok) {
    const err = await verRes.json().catch(() => ({ detail: 'Registration failed' }));
    throw new Error((err as { detail: string }).detail ?? 'Registration failed');
  }
  const result = await verRes.json();

  const ext = credential.getClientExtensionResults() as { prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } } };
  if (window.keyshieldDesktop?.broker && ext?.prf?.enabled === true) {
    try {
      await window.keyshieldDesktop.broker.pinApprovalPasskey({
        response: { ...credPayload, clientExtensionResults: { prf: { enabled: true } } },
      });
    } catch {
      // Pin availability does not affect normal vault enrollment.
    }
  }
  setPasskeyTrust(opts.user.name, '');

  if (ext?.prf?.results?.first) {
    rememberPendingVaultEnrollment(opts.user.name, { attestation: credPayload, challenge: challengeB64url });
  }
  const setup = await enrollPasskeyVault(ext?.prf?.results?.first, credPayload, challengeB64url);
  if (setup.vaultEnrolled) clearPendingVaultEnrollment(opts.user.name);
  if (setup.vaultEnrolled && needsVaultPasskeyEnrollment(opts.user.name)) {
    localStorage.removeItem(PASSKEY_VAULT_SETUP_USER);
  }
  return { ...result, ...setup };
}

/**
 * Path A unlock — fresh WebAuthn ceremony against the CF Worker challenge,
 * derives master key from PRF output, exchanges assertion for a vault JWT,
 * pulls + decrypts the cipher into module state.
 *
 * Done as a separate gesture (not bundled into passkeyLogin) so the user
 * sees one Face ID prompt per security domain: identity (Python session)
 * and vault (CF Worker JWT).
 */
export async function requestVaultUnlock(resumeEnrollment = false): Promise<{ vaultId: string; entryCount: number }> {
  requireVaultSyncUrl();
  const trust = getPasskeyTrust();
  if (!trust) throw new Error('No passkey registered on this device');
  const { userId } = trust;
  const pending = pendingVaultEnrollment(userId);
  if (resumeEnrollment && (!pending || getWalletAddress() !== userId)) {
    throw new Error('No unfinished vault setup was found for this account on this browser.');
  }

  // Reuse Python's options endpoint just to learn allowed credential IDs;
  // the challenge we'll use is the CF Worker's, so the assertion verifies
  // there. We discard Python's challenge.
  let optsRes: Response;
  try {
    optsRes = await fetch(
      `${API_BASE}/auth/passkey/auth-options?user_id=${encodeURIComponent(userId)}`,
    );
  } catch (e) {
    throw describeApiNetError(e, '/auth/passkey/auth-options');
  }
  if (!optsRes.ok) {
    const err = await optsRes.json().catch(() => ({}));
    throw new Error(readApiErrorMessage(err, 'Failed to fetch passkey options'));
  }
  const opts = await optsRes.json();

  const salt = await prfSalt();
  const allowCreds = (opts.allowCredentials ?? []).map((c: { id: string }) => ({
    ...c, id: _b64urlToBuffer(c.id),
  }));
  const unlockAndClearEnrollment = async (prfOutput: ArrayBuffer, assertion: { id: string }) => {
    const result = await unlockVault(prfOutput, assertion);
    if (pending && assertion.id === pending.attestation.id) clearPendingVaultEnrollment(userId);
    if (needsVaultPasskeyEnrollment(userId)) localStorage.removeItem(PASSKEY_VAULT_SETUP_USER);
    return result;
  };

  // Fast path: vaultId was cached at enroll/unlock time → ask CF Worker for
  // a challenge bound to that vaultId and do a single WebAuthn ceremony.
  // Single Face ID prompt, no probe ceremony.
  //
  // Slow path: no cache (e.g. cleared, fresh browser profile) → do the probe
  // ceremony to derive vaultId from PRF, then a second ceremony with the
  // CF-issued challenge. 2 Face ID prompts.
  const cached = getCachedVaultId();
  let cachedChallenge: string | undefined;
  if (cached && !resumeEnrollment) {
    try {
      cachedChallenge = await getCfChallengeForVaultId(cached);
    } catch (err) {
      if (!(err instanceof VaultNotRegisteredError)) throw err;
    }
  }
  if (cachedChallenge) {
    const realOpts = {
      ...opts,
      challenge: _b64urlToBuffer(cachedChallenge),
      allowCredentials: allowCreds,
      extensions: { prf: { eval: { first: salt } } },
    };
    const credential = await navigator.credentials.get({ publicKey: realOpts }) as PublicKeyCredential;
    if (!credential) throw new Error('Passkey authentication cancelled');
    const realExt = credential.getClientExtensionResults() as { prf?: { results?: { first?: ArrayBuffer } } };
    const prfOutput = realExt?.prf?.results?.first;
    if (!prfOutput) throw vaultPasskeyPrfError(true);
    const resp = credential.response as AuthenticatorAssertionResponse;
    const assertion = {
      id: credential.id,
      rawId: _bufferToB64url(credential.rawId),
      type: credential.type,
      response: {
        authenticatorData: _bufferToB64url(resp.authenticatorData),
        clientDataJSON: _bufferToB64url(resp.clientDataJSON),
        signature: _bufferToB64url(resp.signature),
        userHandle: resp.userHandle ? _bufferToB64url(resp.userHandle) : undefined,
      },
    };
    return await unlockAndClearEnrollment(prfOutput, assertion);
  }

  // Probe ceremony — only runs once per device (until cache is cleared).
  const eligible = resumeEnrollment && pending
    ? allowCreds.filter((c: { id: ArrayBuffer }) => _bufferToB64url(c.id) === pending.attestation.rawId)
    : allowCreds;
  if (resumeEnrollment && !eligible.length) throw new Error('The passkey for this unfinished setup is no longer registered to your account.');
  const probeOpts = {
    ...opts,
    challenge: _b64urlToBuffer(opts.challenge),
    allowCredentials: eligible,
    extensions: { prf: { eval: { first: salt } } },
  };
  const probe = await navigator.credentials.get({ publicKey: probeOpts }) as PublicKeyCredential;
  if (!probe) throw new Error('Passkey authentication cancelled');
  const probeExt = probe.getClientExtensionResults() as { prf?: { results?: { first?: ArrayBuffer } } };
  const prfOutput = probeExt?.prf?.results?.first;
  if (!prfOutput) throw vaultPasskeyPrfError(resumeEnrollment);

  let cfChallenge: string;
  try {
    cfChallenge = await getCfChallenge(prfOutput);
  } catch (err) {
    if (!(err instanceof VaultNotRegisteredError)) throw err;
    if (!resumeEnrollment || !pending || probe.id !== pending.attestation.id
      || _bufferToB64url(probe.rawId) !== pending.attestation.rawId) {
      throw new VaultPasskeySetupError('No Device Vault was found for this passkey. Try another passkey or set up Device Vault.');
    }
    await enrollVault(prfOutput, { ...pending.attestation, clientExtensionResults: { prf: { enabled: true } } }, pending.challenge);
    cfChallenge = await getCfChallenge(prfOutput);
  }
  const realOpts = {
    ...opts,
    challenge: _b64urlToBuffer(cfChallenge),
    allowCredentials: [{ type: 'public-key', id: probe.rawId }],
    extensions: { prf: { eval: { first: salt } } },
  };
  const credential = await navigator.credentials.get({ publicKey: realOpts }) as PublicKeyCredential;
  if (!credential) throw new Error('Passkey authentication cancelled');
  const resp = credential.response as AuthenticatorAssertionResponse;
  const assertion = {
    id: credential.id,
    rawId: _bufferToB64url(credential.rawId),
    type: credential.type,
    response: {
      authenticatorData: _bufferToB64url(resp.authenticatorData),
      clientDataJSON: _bufferToB64url(resp.clientDataJSON),
      signature: _bufferToB64url(resp.signature),
      userHandle: resp.userHandle ? _bufferToB64url(resp.userHandle) : undefined,
    },
  };

  return await unlockAndClearEnrollment(prfOutput, assertion);
}

export async function listPasskeys(): Promise<Array<{ id: string; name: string; createdAt: number }>> {
  const res = await apiFetch('/auth/passkey/list');
  if (!res.ok) return [];
  const data = await res.json();
  return data.credentials ?? [];
}

export async function deletePasskey(credId: string): Promise<void> {
  const userId = getWalletAddress();
  const res = await apiFetch(`/auth/passkey/${encodeURIComponent(credId)}`, { method: 'DELETE' });
  if (res.ok && userId && pendingVaultEnrollment(userId)?.attestation.id === credId) clearPendingVaultEnrollment(userId);
}

// ── Base64url helpers ─────────────────────────────────────────────────────

function _b64urlToBuffer(b64url: string): ArrayBuffer {
  const pad = 4 - (b64url.length % 4);
  const b64 = (pad !== 4 ? b64url + '='.repeat(pad) : b64url)
    .replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}

function _bufferToB64url(buf: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

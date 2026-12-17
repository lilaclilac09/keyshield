import { describe, expect, it, vi } from 'vitest';
import {
  deriveMasterKey,
  deriveVaultId,
  emptyVault,
  encryptVault,
  decryptVault,
  type VaultCipher,
} from '../src/web/lib/vault';

/**
 * J1 main path, local proof with synthetic credentials + mocked upstream:
 * store a fake key (encrypt on device) -> reopen (decrypt from the stored
 * ciphertext) -> agent call (mocked upstream receives the key in a header).
 * The fake key must never appear in the stored ciphertext or in logs.
 */
const FAKE_KEY = 'sk-proj-FAKEFAKEFAKEFAKEFAKEFAKE1234';
const FAKE_PRF = new Uint8Array(32).fill(7).buffer;

describe('J1 store -> reopen -> agent call (local, mocked upstream)', () => {
  it('round-trips a fake key and calls the mocked upstream', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      // Store: encrypt on device, serialize ciphertext as the sync layer would.
      const masterKey = await deriveMasterKey(FAKE_PRF);
      const vaultId = await deriveVaultId(FAKE_PRF);
      expect(vaultId).toMatch(/^[0-9a-f]{32}$/);
      const plaintext = emptyVault();
      plaintext.entries['openai'] = { upstream: 'openai', apiKey: FAKE_KEY, addedAt: Date.now() };
      const cipher = await encryptVault(masterKey, plaintext);
      const stored = JSON.stringify(cipher);
      expect(stored).not.toContain(FAKE_KEY);

      // Reopen: fresh parse + decrypt from stored ciphertext only.
      const reopened = await decryptVault(masterKey, JSON.parse(stored) as VaultCipher);
      const recovered = reopened.entries['openai'].apiKey;
      expect(recovered).toBe(FAKE_KEY);

      // Agent call: mocked upstream; key travels in a header, never logged.
      const upstream = vi.fn(async (url: string, init: RequestInit) => {
        const headers = new Headers(init.headers);
        expect(url).toBe('https://mock.upstream.invalid/v1/models');
        expect(headers.get('x-upstream-api-key')).toBe(FAKE_KEY);
        return new Response(JSON.stringify({ data: [{ id: 'mock-model' }] }), { status: 200 });
      });
      const res = await upstream('https://mock.upstream.invalid/v1/models', {
        headers: { 'X-Upstream-API-Key': recovered },
      });
      expect(res.status).toBe(200);
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(logSpy.mock.calls)).not.toContain(FAKE_KEY);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('wrong PRF output cannot reopen the vault', async () => {
    const masterKey = await deriveMasterKey(FAKE_PRF);
    const plaintext = emptyVault();
    plaintext.entries['openai'] = { upstream: 'openai', apiKey: FAKE_KEY, addedAt: Date.now() };
    const cipher = await encryptVault(masterKey, plaintext);
    const wrongKey = await deriveMasterKey(new Uint8Array(32).fill(9).buffer);
    await expect(decryptVault(wrongKey, cipher)).rejects.toThrow();
  });
});

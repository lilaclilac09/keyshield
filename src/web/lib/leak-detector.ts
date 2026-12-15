/**
 * Leak detection for pasted text (logs, chats, code snippets).
 *
 * A bare key pasted into the vault box is an intentional save. A key
 * embedded in surrounding text usually means it was copied out of a log,
 * chat, or repo — i.e. it may already be exposed. This detector reports
 * provider + masked prefix only; the raw key never leaves this module.
 */
import { extractDetectedKeys } from './keychain';

export interface LeakedKey {
  provider: string;
  masked: string;
}

const EXTRA_PATTERNS: { provider: string; re: RegExp }[] = [
  { provider: 'aws', re: /AKIA[0-9A-Z]{16}/g },
  { provider: 'stripe', re: /[rs]k_(?:live|test)_[A-Za-z0-9]{24,}/g },
  { provider: 'slack', re: /xox[baprs]-[A-Za-z0-9-]{10,}/g },
];

function mask(key: string): string {
  return key.length > 12 ? `${key.slice(0, 6)}…${key.slice(-4)}` : '••••';
}

/** Keys found embedded in surrounding text. Bare-key pastes return []. */
export function detectLeakedKeys(text: string): LeakedKey[] {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  const found = new Map<string, LeakedKey>();
  const consider = (provider: string, key: string) => {
    // Intentional save: the paste is just the key itself.
    if (raw.trim() === key) return;
    const id = `${provider}:${key}`;
    if (!found.has(id)) found.set(id, { provider, masked: mask(key) });
  };
  for (const { upstream, key } of extractDetectedKeys(raw)) consider(upstream, key);
  for (const { provider, re } of EXTRA_PATTERNS) {
    for (const match of raw.matchAll(re)) consider(provider, match[0]);
  }
  return [...found.values()];
}

import React, { useState } from 'react';
import { Key, Lock, Plus, ShieldCheck, ArrowRight } from 'lucide-react';
import { VaultItem } from '../../types';
import { VaultItemCard } from '../VaultItemCard';
import { StatCard } from '../ui/Card';
import { detectUpstream, quickPasteError, storeDetectedKeys } from '../../lib/keychain';
import { DEVICE_CALL_SKIPPED, DeviceVaultRequiredError } from '../../lib/device-save';
import { DeviceVaultConsent } from '../DeviceVaultConsent';
import { formatStoredApiCard } from '../../lib/provider-catalog';
import { emitAppFeedback } from '../../lib/app-feedback';
import { humanActionError } from '../../lib/human-usable';
import { VaultSyncChangeError } from '../../lib/vault-sync-status';
import { lockVault, VAULT_SYNC_CONFIG_ERROR, SYNC_URL } from '../../lib/vault-session';
import { emitVaultChanged } from '../../lib/vault-list';
import { AgentApprovalsPanel } from './AgentApprovalsPanel';
import { LeakBanner } from '../LeakBanner';
import { detectLeakedKeys } from '../../lib/leak-detector';

interface Props {
  items: VaultItem[]; total: number; searchQuery: string;
  onAdd: () => void; onDelete: (id: string) => void; onDecrypt: (id: string) => Promise<string>;
  unlocked?: boolean; unlocking?: boolean; unlockError?: string | null; onUnlock?: () => void;
  onStored?: () => void;
}

export const VaultSection: React.FC<Props> = ({ items, total, searchQuery, onAdd, onDelete, onDecrypt, unlocked, unlockError, onStored, onUnlock }) => {
  const [paste, setPaste] = useState('');
  const [busy, setBusy] = useState(false);
  const [busyAction, setBusyAction] = useState<'save' | 'save-call' | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [needsVault, setNeedsVault] = useState(false);
  const detected = detectUpstream(paste);
  const leaks = detectLeakedKeys(paste);

  const saveAndCall = async (alsoCall: boolean) => {
    const gate = quickPasteError(paste);
    if (gate) {
      const detail = humanActionError('vault-save', gate);
      setMsg(detail);
      emitAppFeedback({ kind: 'error', title: 'Cannot save', detail, source: 'save' });
      return;
    }
    setBusy(true); setBusyAction(alsoCall ? 'save-call' : 'save'); setMsg(null); setNeedsVault(false);
    emitAppFeedback({
      kind: 'busy',
      title: alsoCall ? 'Saving and calling…' : 'Saving…',
      source: alsoCall ? 'proxy' : 'save',
    });
    try {
      const stored = await storeDetectedKeys(paste, detected.upstream ?? undefined);
      onStored?.();
      if (alsoCall) {
        const line = DEVICE_CALL_SKIPPED;
        setMsg(line);
        emitAppFeedback({
          kind: 'success',
          title: 'Saved on this device',
          detail: line,
          source: 'proxy',
        });
      } else {
        const line = `Saved ${stored.length} on this device.`;
        setMsg(line);
        emitAppFeedback({ kind: 'success', title: 'Saved to vault', detail: line, source: 'save' });
      }
      setPaste('');
    } catch (err) {
      setNeedsVault(err instanceof DeviceVaultRequiredError);
      if (err instanceof VaultSyncChangeError) {
        emitAppFeedback({ kind: 'error', title: 'Save failed', source: 'save' });
        return;
      }
      const detail = humanActionError('vault-save', err);
      setMsg(detail);
      emitAppFeedback({ kind: 'error', title: 'Save failed', detail, source: 'save' });
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  };

  return (
  <div className="space-y-6">
    {window.keyshieldDesktop?.broker && <AgentApprovalsPanel broker={window.keyshieldDesktop.broker} />}
    <div className="rounded-xl border border-[#243365] bg-[#131c39] p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-[16px] font-semibold text-white">Keychain — paste a key</p>
        {unlocked && (
          <button
            type="button"
            onClick={() => { lockVault(); emitVaultChanged(); }}
            className="h-8 shrink-0 px-3 rounded-lg border border-[#243365] text-[11px] uppercase tracking-wider text-[#a8b3d8] hover:text-white hover:bg-white/5 inline-flex items-center gap-1.5 transition-colors"
          >
            <Lock size={12} /> Lock
          </button>
        )}
      </div>
      <p className="text-[12px] text-[#8a96c2]">Dashboard saves require an unlocked Device Vault: keys are encrypted on this device and only ciphertext is synced. They are not saved locally in plaintext. Enter or paste the credential you want to save. The Safari extension saves to its own separate vault.</p>
      <p className="text-[12px] text-[#8a96c2]">Per-agent use of Device Vault keys is not available in this app. Saving here does not give agents access. Approval exists only as an opt-in development mock, not in the packaged app.</p>
      <p className="text-[12px] text-[#8a96c2]">Legacy non-ZK /manage/store records are separate: they contain backend-readable plaintext, local to this device only if the backend runs here. Dashboard saves do not use that path.</p>
      <textarea value={paste} onChange={(e) => setPaste(e.target.value)} rows={2} placeholder="sk-or-…  sk-proj-…  gsk_…  helius UUID…" className="w-full rounded-lg bg-[#0e1631] border border-[#243365] px-3 py-2 text-[14px] font-mono text-white placeholder:text-[#3e4a72]" />
      <LeakBanner leaks={leaks} />
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[13px] text-[#8a96c2]">{detected.matched ? `Provider from your paste: ${detected.upstream} ${detected.prefix}` : 'Paste a key to recognize its provider'}</span>
        <button type="button" disabled={busy || !paste.trim()} onClick={() => void saveAndCall(false)} className="h-9 px-3 rounded-lg bg-white text-black text-[13px] font-semibold disabled:opacity-50">{busyAction === 'save' ? 'Saving…' : 'Save'}</button>
        <button type="button" disabled={busy || !detected.upstream} onClick={() => void saveAndCall(true)} className="h-9 px-3 rounded-lg border border-zinc-500 text-white text-[13px] font-semibold disabled:opacity-50">{busyAction === 'save-call' ? 'Saving + Calling…' : 'Save + Call'}</button>
      </div>
      {busy && <p className="text-[12px] text-[#8a96c2]">Next step: wait for the save result before closing this window.</p>}
      {msg && <p className="text-[13px] text-[#a8b3d8]">{msg}</p>}
      {!SYNC_URL
        ? <p role="alert" className="text-[13px] text-red-300">{VAULT_SYNC_CONFIG_ERROR}</p>
        : (needsVault || !unlocked) && <DeviceVaultConsent onUnlock={onUnlock} />}
    </div>
    <div data-testid="vault-saved-apis" className="rounded-xl border border-[#243365] bg-[#0e1631] p-4 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <p className="text-[28px] font-bold tracking-tight text-white leading-none">
          {total === 1 ? '1 saved' : `${total} saved`}
        </p>
        <p className="text-[12px] text-[#8a96c2]">`/manage/vault` · hidden until you click reveal</p>
      </div>
      {items.length > 0 ? (
        <div className="space-y-2">
          {items.map((item) => {
            const card = formatStoredApiCard({
              name: item.name,
              upstream: item.upstream || '',
              prefix: item.prefix,
              family: item.family,
              product: item.product,
              domain: item.domain,
              expires_at: item.expiryDate,
              created_at: Number.isFinite(item.createdAt) ? new Date(item.createdAt).toISOString() : null,
              notes: item.notes,
            });
            return (
            <div key={item.id} className="flex items-baseline justify-between gap-3 rounded-lg border border-[#243365] bg-[#131c39] px-3 py-2">
              <div className="min-w-0">
                <strong className="text-[13px] text-white">{card.title}</strong>
                <p className="text-[11px] text-[#8a96c2]">{card.subtitle} · {card.meta}</p>
              </div>
              {item.id.startsWith('device:') ? (
                <p className="text-[11px] text-[#8a96c2]">Per-agent use of Device Vault keys is not available in this app.</p>
              ) : <code className="text-[11px] text-[#93b4ff] break-all">{item.prefix || `Legacy proxy URL — separate from Device Vault: ${item.value}`}</code>}
            </div>
            );
          })}
        </div>
      ) : (
        <p className="text-[13px] text-[#8a96c2]">
          {searchQuery
            ? 'No secrets match your search'
            : 'No keys in this session yet. Paste a key to save it in your Device Vault.'}
        </p>
      )}
    </div>
    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
      <StatCard label="Total Secrets" value={total} hint="hidden until you reveal" />
      <StatCard label="Used This Week" value={items.filter(i => Date.now() - i.lastUsedAt < 86400000 * 7).length} hint="across agents and apps" />
      <StatCard label="Expiring Soon" value={items.filter(i => { if (!i.expiryDate) return false; const d = (new Date(i.expiryDate).getTime() - Date.now()) / 86400000; return d >= 0 && d <= 14; }).length} hint="within 14 days" />
    </div>
    {unlockError && <p className="text-[12px] text-red-400">{unlockError}</p>}
    {items.length === 0 ? (
      <div className="rounded-xl border border-dashed border-[#243365]/50 py-16 flex flex-col items-center justify-center text-center px-6">
        <div className="w-12 h-12 rounded-xl bg-[#131c39] border border-[#243365]/50 flex items-center justify-center mb-4">
          <Key size={20} className="text-white" strokeWidth={1.75} />
        </div>
        <p className="text-[14px] text-[#e8ecff] font-medium">{searchQuery ? 'No secrets match your search' : 'Your vault is empty'}</p>
        <p className="text-[12px] text-[#8a96c2] mt-1 mb-5">{searchQuery ? '' : 'Unlock your Device Vault, then paste a key or choose Add Secret.'}</p>
        {!searchQuery && (
          <>
            <button onClick={onAdd} className="h-9 px-4 rounded-lg bg-white hover:bg-zinc-200 text-black text-[13px] font-semibold uppercase tracking-wider inline-flex items-center gap-2 transition-colors">
              <Plus size={14} /> Add Secret
            </button>
            <div className="mt-8 w-full max-w-lg">
              <div className="flex items-center gap-2 mb-3">
                <ShieldCheck size={13} className="text-emerald-400" />
                <span className="text-[11px] font-semibold text-[#8a96c2] uppercase tracking-wider">How it works</span>
              </div>
              <div className="flex items-center justify-center gap-2 text-[11px] text-[#8a96c2] flex-wrap">
                <span className="px-2 py-1 rounded bg-[#131c39] border border-[#243365]/50 text-white">Add key here</span>
                <ArrowRight size={11} className="text-[#3e4a72]" />
                <span className="px-2 py-1 rounded bg-[#131c39] border border-[#243365]/50 text-[#a8b3d8]">Encrypted on device</span>
                <ArrowRight size={11} className="text-[#3e4a72]" />
                <span className="px-2 py-1 rounded bg-[#131c39] border border-[#243365]/50 text-[#a8b3d8]">Ciphertext-only sync</span>
                <ArrowRight size={11} className="text-[#3e4a72]" />
                <span className="px-2 py-1 rounded bg-emerald-950/40 border border-emerald-900/30 text-emerald-400">Per-agent use unavailable</span>
              </div>
              <p className="text-[10px] text-[#5e6a91] mt-2">
                Saving Device Vault keys does not enable per-agent use in this app.
              </p>
            </div>
          </>
        )}
      </div>
    ) : (
      <div key={unlocked ? 'unlocked' : 'locked'} className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {items.map(item => <VaultItemCard key={item.id} item={item} onDelete={onDelete} onDecrypt={onDecrypt} />)}
      </div>
    )}
  </div>
  );
};

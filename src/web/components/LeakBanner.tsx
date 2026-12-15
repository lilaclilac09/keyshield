import React from 'react';
import { ShieldAlert } from 'lucide-react';
import type { LeakedKey } from '../lib/leak-detector';

/** Warns when pasted text contains a key embedded in other text (log/chat). */
export const LeakBanner: React.FC<{ leaks: LeakedKey[] }> = ({ leaks }) => {
  if (!leaks.length) return null;
  return (
    <div role="alert" data-testid="leak-banner" className="rounded-lg border border-red-400/40 bg-red-400/10 px-3 py-2.5 space-y-1">
      <p className="flex items-center gap-2 text-[13px] font-semibold text-red-200">
        <ShieldAlert size={14} /> Possible leaked key in this paste
      </p>
      <p className="text-[12px] text-red-100/90 leading-relaxed">
        Found {leaks.map((l) => `${l.provider} ${l.masked}`).join(', ')} inside other text.
        If this came from a log, chat, or repo, treat the key as exposed: rotate it at the
        provider first, then save the new key here. Saving alone does not un-leak it.
      </p>
    </div>
  );
};

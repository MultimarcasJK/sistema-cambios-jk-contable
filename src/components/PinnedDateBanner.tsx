'use client';

import React, { useEffect } from 'react';
import { Lock, X } from 'lucide-react';
import { AppMode } from '@/types';
import { formatPinnedDateLabel, usePinnedDate } from '@/lib/pinned-date';

interface PinnedDateBannerProps {
  appMode: AppMode;
  closuresCount?: number;
}

export function PinnedDateBanner({ appMode, closuresCount }: PinnedDateBannerProps) {
  const { pinnedDate, unpinDate, syncPinnedDate } = usePinnedDate(appMode);

  useEffect(() => {
    syncPinnedDate();
  }, [closuresCount, syncPinnedDate]);

  if (!pinnedDate) return null;

  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-400 bg-amber-50 px-3.5 py-2 text-xs text-amber-950 shadow-xs">
      <div className="flex items-center gap-2 font-semibold">
        <Lock className="w-4 h-4 text-amber-600 shrink-0" />
        <span>
          Fecha fija activa:{' '}
          <strong className="font-mono font-black text-amber-900 uppercase">
            {formatPinnedDateLabel(pinnedDate)}
          </strong>{' '}
          <span className="font-normal text-amber-800">
            (se usa en todos los formularios con candado hasta que la quites, se cierre ese día o pase la medianoche)
          </span>
        </span>
      </div>
      <button
        type="button"
        onClick={unpinDate}
        className="inline-flex items-center gap-1 rounded-lg bg-amber-600 hover:bg-amber-700 px-2.5 py-1 text-[11px] font-bold text-white transition cursor-pointer shadow-2xs"
        title="Quitar fecha fija y volver a usar la fecha de hoy"
      >
        <X className="w-3.5 h-3.5" />
        <span>Quitar</span>
      </button>
    </div>
  );
}

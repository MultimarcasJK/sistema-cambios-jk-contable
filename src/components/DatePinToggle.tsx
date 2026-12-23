'use client';

import React from 'react';
import { Lock, Unlock } from 'lucide-react';

interface DatePinToggleProps {
  isPinned: boolean;
  onToggle: () => void;
}

export function DatePinToggle({ isPinned, onToggle }: DatePinToggleProps) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold border transition cursor-pointer ${
        isPinned
          ? 'bg-amber-400 text-amber-950 border-amber-500 shadow-2xs'
          : 'bg-slate-100 text-slate-600 border-slate-200 hover:text-slate-900 hover:bg-slate-200/70'
      }`}
      title={
        isPinned
          ? 'Fecha fija activa: clic para soltar y volver a hoy'
          : 'Fijar esta fecha para que no se reinicie al cambiar de pestaña'
      }
    >
      {isPinned ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
      <span>{isPinned ? 'Fija' : 'Fijar'}</span>
    </button>
  );
}

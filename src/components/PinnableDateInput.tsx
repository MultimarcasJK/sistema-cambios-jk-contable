'use client';

import React from 'react';
import { AppMode } from '@/types';
import { usePinnedDate } from '@/lib/pinned-date';
import { DatePinToggle } from '@/components/DatePinToggle';

interface PinnableDateInputProps {
  mode: AppMode;
  value: string;
  onChange: (date: string) => void;
  label?: React.ReactNode;
  labelClassName?: string;
  /** Clases comunes del input (sin colores de borde/fondo) */
  inputClassName: string;
  /** Colores del input cuando la fecha NO está fija */
  unpinnedInputClassName?: string;
  /** Clases del input cuando la fecha está fija (por defecto: borde ámbar) */
  pinnedInputClassName?: string;
  required?: boolean;
}

/**
 * Campo de fecha con el candado "Fijar". La fecha fija es la misma para toda la
 * unidad (Detal o Mayor), así que se comparte con Ventas, Ingresos/Gastos, Abonos, etc.
 */
export function PinnableDateInput({
  mode,
  value,
  onChange,
  label = 'Fecha',
  labelClassName = 'block text-xs font-semibold text-slate-600',
  inputClassName,
  unpinnedInputClassName = 'border-slate-300',
  pinnedInputClassName = 'border-amber-400 bg-amber-50/60 text-slate-900 font-semibold',
  required,
}: PinnableDateInputProps) {
  const { pinnedDate, pinDate, unpinDate } = usePinnedDate(mode);
  const isPinned = !!pinnedDate && pinnedDate === value;

  return (
    <div>
      <div className="flex items-center justify-between mb-1 gap-1.5">
        <label className={labelClassName}>{label}</label>
        <DatePinToggle
          isPinned={isPinned}
          onToggle={() => {
            if (isPinned) unpinDate();
            else if (value) pinDate(value);
          }}
        />
      </div>
      <input
        type="date"
        value={value}
        onChange={(e) => {
          const next = e.target.value;
          onChange(next);
          if (pinnedDate && next) pinDate(next);
        }}
        className={`${inputClassName} ${isPinned ? pinnedInputClassName : unpinnedInputClassName}`}
        required={required}
      />
    </div>
  );
}

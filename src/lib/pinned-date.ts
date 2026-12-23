'use client';

import { useEffect, useState, useCallback } from 'react';
import { AppMode } from '@/types';
import { localDateStr } from '@/lib/dates';
import { StorageService } from '@/lib/storage';

const EVENT_NAME = 'cambiosjk_pinned_date_changed';

interface StoredPinnedDate {
  date: string;
  savedOn: string;
}

function storageKey(mode: AppMode): string {
  return `cambiosjk_${mode}_pinned_date_v1`;
}

function isValidIsoDate(d: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(d);
}

function dispatchChange(mode: AppMode, date: string | null) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: { mode, date } }));
}

/**
 * Lee la fecha fija activa para el modo dado.
 * Se limpia automáticamente si:
 *  - Cambió el día calendario (savedOn !== hoy), o
 *  - Esa fecha ya quedó cerrada en Cierre (StorageService.isDayLocked).
 */
export function getPinnedDate(mode: AppMode, todayOverride?: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(storageKey(mode));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredPinnedDate>;
    if (!parsed.date || !parsed.savedOn || !isValidIsoDate(parsed.date)) {
      localStorage.removeItem(storageKey(mode));
      return null;
    }
    const today = todayOverride || localDateStr();
    if (parsed.savedOn !== today) {
      localStorage.removeItem(storageKey(mode));
      return null;
    }
    if (StorageService.isDayLocked(parsed.date, mode)) {
      localStorage.removeItem(storageKey(mode));
      return null;
    }
    return parsed.date;
  } catch {
    return null;
  }
}

export function setPinnedDate(date: string, mode: AppMode, todayOverride?: string): string | null {
  if (typeof window === 'undefined') return null;
  if (!isValidIsoDate(date)) return null;
  if (StorageService.isDayLocked(date, mode)) {
    clearPinnedDate(mode);
    return null;
  }
  const payload: StoredPinnedDate = {
    date,
    savedOn: todayOverride || localDateStr(),
  };
  try {
    localStorage.setItem(storageKey(mode), JSON.stringify(payload));
  } catch {
    // sin espacio en localStorage
  }
  dispatchChange(mode, date);
  return date;
}

export function clearPinnedDate(mode: AppMode): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem(storageKey(mode));
  } catch {
    // ignorar
  }
  dispatchChange(mode, null);
}

/**
 * Fecha inicial que deben usar los formularios: la fecha fija si existe, si no hoy.
 */
export function getEffectiveDate(mode: AppMode, todayOverride?: string): string {
  return getPinnedDate(mode, todayOverride) || todayOverride || localDateStr();
}

export function formatPinnedDateLabel(isoDate: string): string {
  if (!isValidIsoDate(isoDate)) return isoDate;
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.toLocaleDateString('es-ES', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export function usePinnedDate(mode: AppMode) {
  const [pinnedDate, setState] = useState<string | null>(() => getPinnedDate(mode));

  const sync = useCallback(() => {
    setState(getPinnedDate(mode));
  }, [mode]);

  useEffect(() => {
    sync();
    const handler = () => sync();
    window.addEventListener(EVENT_NAME, handler);
    window.addEventListener('storage', handler);
    return () => {
      window.removeEventListener(EVENT_NAME, handler);
      window.removeEventListener('storage', handler);
    };
  }, [sync]);

  const pinDate = useCallback(
    (date: string) => {
      const saved = setPinnedDate(date, mode);
      setState(saved);
    },
    [mode]
  );

  const unpinDate = useCallback(() => {
    clearPinnedDate(mode);
    setState(null);
  }, [mode]);

  return {
    pinnedDate,
    pinDate,
    unpinDate,
    syncPinnedDate: sync,
    effectiveDate: pinnedDate || localDateStr(),
  };
}

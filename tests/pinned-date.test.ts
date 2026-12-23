import { describe, it, expect, beforeEach } from 'vitest';
import { getPinnedDate, setPinnedDate, clearPinnedDate, getEffectiveDate } from '@/lib/pinned-date';

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
  };
}

describe('pinned-date (Candado de fecha fija)', () => {
  beforeEach(() => {
    const mem = createMemoryStorage();
    (globalThis as any).window = {
      dispatchEvent: () => true,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    (globalThis as any).localStorage = mem;
    (globalThis as any).CustomEvent = class {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    };
  });

  it('guarda y recupera la fecha fija para el mismo día calendario', () => {
    setPinnedDate('2026-12-22', 'detal', '2026-12-22');
    expect(getPinnedDate('detal', '2026-12-22')).toBe('2026-12-22');
    expect(getEffectiveDate('detal', '2026-12-22')).toBe('2026-12-22');
  });

  it('se desactiva automáticamente cuando cambia el día calendario', () => {
    setPinnedDate('2026-12-22', 'detal', '2026-12-22');
    expect(getPinnedDate('detal', '2026-12-23')).toBeNull();
    expect(getEffectiveDate('detal', '2026-12-23')).toBe('2026-12-23');
  });

  it('mantiene aislados los modos detal y mayor y permite quitarla manualmente', () => {
    setPinnedDate('2026-12-22', 'detal', '2026-12-22');
    expect(getPinnedDate('mayor', '2026-12-22')).toBeNull();

    clearPinnedDate('detal');
    expect(getPinnedDate('detal', '2026-12-22')).toBeNull();
  });
});

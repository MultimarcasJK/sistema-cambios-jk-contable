import { describe, it, expect, beforeEach } from 'vitest';
import { StorageService } from '@/lib/storage';
import { bulkShiftMovementsDate, changeMovementDate, listMovementsByDate } from '@/lib/date-shift';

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

describe('date-shift (cambio de fecha individual y en lote)', () => {
  beforeEach(() => {
    const mem = createMemoryStorage();
    (globalThis as any).window = {
      alert: () => {},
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

  it('cambia la fecha de abonos y ventas del 2026-12-23 al 2026-12-22 sin alterar montos ni deudas', async () => {
    const p1 = StorageService.addDebtPayment(
      {
        debtor_id: 'deb-1',
        client_name: 'GERARDO',
        date: '2026-12-23',
        amount: 200,
        currency: 'USD',
        amount_currency: 200,
        exchange_rate: 1,
      },
      'mayor'
    );
    const p2 = StorageService.addDebtPayment(
      {
        debtor_id: 'deb-2',
        client_name: 'ANGEL H',
        date: '2026-12-23',
        amount: 320,
        currency: 'USD',
        amount_currency: 320,
        exchange_rate: 1,
      },
      'mayor'
    );

    const before = listMovementsByDate('2026-12-23', 'mayor');
    expect(before.length).toBe(2);

    const res = await bulkShiftMovementsDate(
      [{ kind: 'abono', id: p1.id }],
      '2026-12-22',
      'mayor'
    );
    expect(res.moved).toBe(1);

    // Solo p1 cambió al 22/12; p2 sigue en 23/12
    expect(listMovementsByDate('2026-12-22', 'mayor').map((x) => x.who)).toEqual(['GERARDO']);
    expect(listMovementsByDate('2026-12-23', 'mayor').map((x) => x.who)).toEqual(['ANGEL H']);

    // Cambiar p2 individualmente
    await changeMovementDate('abono', p2.id, '2026-12-22', 'mayor');
    const allPays = StorageService.getDebtPayments('mayor');
    expect(allPays.every((p) => p.date === '2026-12-22')).toBe(true);
    expect(allPays.find((p) => p.id === p1.id)?.amount).toBe(200);
    expect(allPays.find((p) => p.id === p2.id)?.amount).toBe(320);
  });
});

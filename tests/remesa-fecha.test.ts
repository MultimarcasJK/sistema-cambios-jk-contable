import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Account } from '@/types';

// Supabase falso: ninguna tabla responde, todo queda local
vi.mock('../src/lib/supabase-sync', () => {
  const proxy = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop.startsWith('fetch')) return async () => null;
        return async () => true;
      },
    }
  );
  return { SupabaseSyncService: proxy };
});

import { StorageService } from '@/lib/storage';
import { setActor } from '@/lib/actor';
import { localDateStr } from '@/lib/dates';

const MODE = 'mayor' as const;

function seedAccount(balance: number) {
  const acc: Account = {
    id: 'acc-usd',
    name: 'PICHINCHA',
    currency: 'USD',
    type: 'banco',
    current_balance: balance,
    initial_balance: balance,
    created_at: '2026-10-01T00:00:00Z',
    is_active: true,
  } as Account;
  localStorage.setItem(StorageService.getAccountsKey(MODE), JSON.stringify([acc]));
}

function nuevaRemesa(fiado: number, fecha?: string) {
  return StorageService.createRemesa(
    {
      remitente_id: 'rem-1',
      remitente_name: 'LUIS TORRES',
      beneficiario: { id: 'ben-1', name: 'MARIA', country: 'VENEZUELA' },
      pais_pago: 'VENEZUELA',
      moneda_origen: 'USD',
      monto_enviar: 100,
      comision: 5,
      total_cobrado: 105,
      monto_fiado: fiado,
      fiado_usd: fiado,
      tasa_cliente: 40,
      moneda_pago: 'VES',
      monto_pago: 4000,
      tasa_costo: 42,
      tasa_origen_usd: 1,
      costo_usd: 95.2381,
      ganancia_usd: 9.7619,
      cuenta_cobro_id: 'acc-usd',
      metodo_pago: 'cuenta_propia',
    },
    MODE,
    fecha
  );
}

beforeEach(() => {
  localStorage.clear();
  setActor({ id: 'u1', email: 'admin@test', rol: 'ADMIN' });
  seedAccount(1000);
});

describe('remesa con fecha anterior', () => {
  it('guarda la fecha elegida en la remesa y en su historial', () => {
    const r = nuevaRemesa(0, '2026-12-20');
    expect(r.date).toBe('2026-12-20');
    expect(r.historial[0].date).toBe('2026-12-20');
  });

  it('sin fecha usa la de hoy', () => {
    const r = nuevaRemesa(0);
    expect(r.date).toBe(localDateStr());
  });

  it('no deja registrar en un día cerrado', () => {
    localStorage.setItem(
      StorageService.getClosuresKey(MODE),
      JSON.stringify([{ id: 'c1', date: '2026-12-21', created_at: '2026-12-21T23:00:00Z' }])
    );
    expect(() => nuevaRemesa(0, '2026-12-20')).toThrow();
    expect(StorageService.getRemesas(MODE)).toHaveLength(0);
  });
});

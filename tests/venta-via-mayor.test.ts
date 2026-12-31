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
import { buildLedger, entryIsBalanced } from '@/lib/ledger';
import { VIA_MAYOR, mayorTxIdFor, purchaseIdFor } from '@/lib/via-mayor';

function acc(id: string, currency: string, balance: number): Account {
  return {
    id,
    name: id.toUpperCase(),
    currency,
    type: 'banco',
    current_balance: balance,
    initial_balance: balance,
    created_at: '2026-10-01T00:00:00Z',
    is_active: true,
  } as Account;
}

const bal = (mode: 'detal' | 'mayor', id: string) =>
  StorageService.getAccounts(mode).find((a) => a.id === id)!.current_balance;
const deudaMayor = () =>
  StorageService.getDebtors('mayor').find((d) => d.client_name === 'CLIENTE DETAL')?.current_debt ?? 0;
const deudaProveedor = () => StorageService.getSuppliers('detal').find((s) => s.id === 'sup-jm')!.current_debt_usd;

function vender() {
  // Cliente paga 100 USD en Detal; le llegan 380.000 COP desde la cuenta de Colombia del Mayor.
  // El Mayor le cobra a Detal a 4.000 (95 USD).
  return StorageService.addVentaViaMayor({
    detalTx: {
      date: '2026-12-30',
      client_name: 'CLIENTE PRUEBA',
      currency: 'COP',
      amount_ves: 380000,
      buy_price: 4000,
      sell_price: 3800,
      total_to_pay: 100,
      received_account_id: 'det-usd',
      amount_received: 100,
      payment_status: 'PAGADO',
      commission: 0,
      profit_usd: 5,
    },
    supplierId: 'sup-jm',
    mayorClientName: 'Cliente Detal',
    mayorAccountId: 'may-cop',
    costUsd: 95,
    mayorBuyPrice: 4100,
  });
}

beforeEach(() => {
  localStorage.clear();
  setActor({ id: 'u1', email: 'admin@test', rol: 'ADMIN' });
  localStorage.setItem(StorageService.getAccountsKey('detal'), JSON.stringify([acc('det-usd', 'USD', 1000)]));
  localStorage.setItem(StorageService.getAccountsKey('mayor'), JSON.stringify([acc('may-cop', 'COP', 5000000)]));
  localStorage.setItem(
    StorageService.getSuppliersKey('detal'),
    JSON.stringify([{ id: 'sup-jm', name: 'PROVEEDOR MAYOR', type: 'MIXTO', current_debt_usd: 0 }])
  );
  StorageService.addClient({ name: 'CLIENTE DETAL' }, 'mayor');
});

describe('venta de Detal que sale por el Mayor', () => {
  it('anota la venta en Detal, la deuda con el proveedor y la venta por cobrar en el Mayor', () => {
    const tx = vender();
    expect(tx.paid_account_id).toBe(VIA_MAYOR);
    expect(bal('detal', 'det-usd')).toBe(1100);
    expect(deudaProveedor()).toBe(95);
    expect(bal('mayor', 'may-cop')).toBe(5000000 - 380000);
    expect(deudaMayor()).toBe(95);
    const mtx = StorageService.getTransactionsMayor('mayor').find((t) => t.id === mayorTxIdFor(tx.id))!;
    expect(mtx.client_name).toBe('CLIENTE DETAL');
    expect(mtx.total_to_pay).toBe(95);
    expect(mtx.profit_usd).toBeCloseTo(95 - 380000 / 4100, 3);
    expect(StorageService.getClients('mayor').filter((c) => c.name === 'CLIENTE DETAL')).toHaveLength(1);
  });

  it('al anular desde Detal se deshace todo', async () => {
    const tx = vender();
    await StorageService.deleteTransactionMayor(tx.id, 'detal');
    expect(bal('detal', 'det-usd')).toBe(1000);
    expect(deudaProveedor()).toBe(0);
    expect(bal('mayor', 'may-cop')).toBe(5000000);
    expect(deudaMayor()).toBe(0);
    expect(StorageService.getSupplierPurchases('detal').some((p) => p.id === purchaseIdFor(tx.id))).toBe(false);
  });

  it('al anular desde el Mayor también se anula la de Detal', async () => {
    const tx = vender();
    await StorageService.deleteTransactionMayor(mayorTxIdFor(tx.id), 'mayor');
    expect(StorageService.getTransactionsMayor('detal')).toHaveLength(0);
    expect(deudaProveedor()).toBe(0);
    expect(deudaMayor()).toBe(0);
    expect(bal('mayor', 'may-cop')).toBe(5000000);
  });

  it('no deja borrar sola la deuda desde Proveedores ni cambiar la cuenta de salida', async () => {
    const tx = vender();
    await expect(StorageService.deleteSupplierPurchase(purchaseIdFor(tx.id), 'detal')).rejects.toThrow();
    expect(() =>
      StorageService.editTransactionMayor(tx.id, { paid_account_id: 'det-usd' }, 'detal')
    ).toThrow();
  });

  it('los asientos quedan balanceados y las cuentas cuadran con el libro', () => {
    vender();
    const led = buildLedger(StorageService.getLedgerSources());
    expect(led.asientos.every(entryIsBalanced)).toBe(true);
    expect(led.cuadre.every((c) => Math.abs(c.diferencia) < 0.005)).toBe(true);
    expect(led.cuentas?.some?.((c: { nombre: string }) => c.nombre.includes('VIA_MAYOR')) ?? false).toBe(false);
  });
});

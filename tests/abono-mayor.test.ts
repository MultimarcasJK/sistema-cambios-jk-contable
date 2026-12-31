import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Account, TransactionMayor } from '@/types';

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
import { COBRO_MAYOR, mayorDebtPaymentIdFor, supplierPaymentIdFor, supplierPaymentIdForAbono } from '@/lib/via-mayor';
import { packPaymentCurrency, unpackPaymentCurrency } from '@/lib/client-fee';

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
const deudaCliente = () =>
  StorageService.getDebtors('mayor').find((d) => d.client_name === 'CLIENTE DETAL')?.current_debt ?? 0;
const deudaProveedor = () => StorageService.getSuppliers('detal').find((s) => s.id === 'sup-m')!.current_debt_usd;

beforeEach(() => {
  localStorage.clear();
  setActor({ id: 'u1', email: 'admin@test', rol: 'ADMIN' });
  localStorage.setItem(
    StorageService.getAccountsKey('detal'),
    JSON.stringify([acc('det-usd', 'USD', 1000), acc('det-ves', 'VES', 100000)])
  );
  localStorage.setItem(
    StorageService.getAccountsKey('mayor'),
    JSON.stringify([acc('may-caja', 'USD', 0), acc('may-zelle', 'USD', 0), acc('may-cop', 'COP', 0)])
  );
  localStorage.setItem(
    StorageService.getSuppliersKey('detal'),
    JSON.stringify([{ id: 'sup-m', name: 'PROVEEDOR MAYOR', type: 'MIXTO', current_debt_usd: 0 }])
  );
  StorageService.addClient({ name: 'CLIENTE DETAL' }, 'mayor');
});

describe('abono a proveedor con moneda y abono enlazado en el Mayor', () => {
  it('descuenta la cuenta en su moneda y la deuda en USD', () => {
    StorageService.addSupplierPayment(
      {
        date: '2026-12-31',
        supplier_id: 'sup-m',
        supplier_name: 'PROVEEDOR MAYOR',
        amount_usd: 100,
        account_id: 'det-ves',
        currency: 'VES',
        amount_currency: 50000,
        exchange_rate: 500,
      },
      'detal'
    );
    expect(bal('detal', 'det-ves')).toBe(50000);
    expect(deudaProveedor()).toBe(-100);
  });

  it('anota el abono del cliente en el Mayor y al anular se deshacen los dos', async () => {
    const pay = StorageService.addSupplierPayment(
      { date: '2026-12-31', supplier_id: 'sup-m', supplier_name: 'PROVEEDOR MAYOR', amount_usd: 400, account_id: 'det-usd' },
      'detal',
      { mayorMirror: { client_name: 'Cliente Detal', account_id: 'may-caja', amount_currency: 400 } }
    );
    expect(bal('detal', 'det-usd')).toBe(600);
    expect(bal('mayor', 'may-caja')).toBe(400);
    expect(deudaProveedor()).toBe(-400);
    expect(deudaCliente()).toBe(-400);
    expect(StorageService.getDebtPayments('mayor').some((p) => p.id === mayorDebtPaymentIdFor(pay.id))).toBe(true);

    // Anular desde el Mayor anula también el de Detal
    await StorageService.deleteDebtPayment(mayorDebtPaymentIdFor(pay.id), 'mayor');
    expect(StorageService.getSupplierPayments('detal')).toHaveLength(0);
    expect(bal('detal', 'det-usd')).toBe(1000);
    expect(bal('mayor', 'may-caja')).toBe(0);
    expect(deudaCliente()).toBe(0);
  });

  it('la moneda viaja en la nota hacia Supabase y vuelve', () => {
    const packed = packPaymentCurrency('Ref 123', 'VES', 50000, 500);
    expect(unpackPaymentCurrency(packed)).toEqual({ notes: 'Ref 123', currency: 'VES', amount_currency: 50000, exchange_rate: 500 });
  });
});

describe('venta de Detal cobrada en el Mayor', () => {
  function vender(): TransactionMayor {
    const tx = StorageService.addTransactionMayor(
      {
        date: '2026-12-31',
        client_name: 'CLIENTE PRUEBA',
        currency: 'VES',
        amount_ves: 19000,
        buy_price: 100,
        sell_price: 95,
        total_to_pay: 200,
        received_account_id: COBRO_MAYOR,
        amount_received: 200,
        payment_status: 'PAGADO',
        paid_account_id: 'det-ves',
        commission: 0,
        profit_usd: 10,
      },
      'detal'
    );
    StorageService.linkCobroMayor(tx, {
      supplierId: 'sup-m',
      mayorClientName: 'CLIENTE DETAL',
      mayorAccountId: 'may-zelle',
      amountCurrency: 200,
    });
    return tx;
  }

  it('no sube cuentas de Detal, baja la deuda con el proveedor y entra el abono en el Mayor', () => {
    vender();
    expect(bal('detal', 'det-usd')).toBe(1000);
    expect(bal('detal', 'det-ves')).toBe(100000 - 19000);
    expect(deudaProveedor()).toBe(-200);
    expect(bal('mayor', 'may-zelle')).toBe(200);
    expect(deudaCliente()).toBe(-200);
    expect(StorageService.getDebtors('detal').some((d) => d.client_name === 'CLIENTE PRUEBA' && d.current_debt > 0)).toBe(false);
  });

  it('al anular la venta se deshace todo, y el abono no se puede borrar solo', async () => {
    const tx = vender();
    await expect(StorageService.deleteSupplierPayment(supplierPaymentIdFor(tx.id), 'detal')).rejects.toThrow();
    await StorageService.deleteTransactionMayor(tx.id, 'detal');
    expect(bal('detal', 'det-ves')).toBe(100000);
    expect(deudaProveedor()).toBe(0);
    expect(bal('mayor', 'may-zelle')).toBe(0);
    expect(deudaCliente()).toBe(0);
  });

  it('los asientos quedan balanceados y las cuentas cuadran con el libro', () => {
    vender();
    StorageService.addSupplierPayment(
      {
        date: '2026-12-31',
        supplier_id: 'sup-m',
        supplier_name: 'PROVEEDOR MAYOR',
        amount_usd: 10,
        account_id: 'det-ves',
        currency: 'VES',
        amount_currency: 5000,
        exchange_rate: 500,
      },
      'detal'
    );
    const led = buildLedger(StorageService.getLedgerSources());
    expect(led.asientos.every(entryIsBalanced)).toBe(true);
    expect(led.cuadre.every((c) => Math.abs(c.diferencia) < 0.005)).toBe(true);
  });
});

describe('abono de cliente de Detal cobrado en el Mayor', () => {
  const deudaDetal = () =>
    StorageService.getDebtors('detal').find((d) => d.client_name === 'CLIENTE PRUEBA')?.current_debt ?? 0;

  function abonar() {
    return StorageService.addAbonoCobroMayor(
      {
        debtor_id: '',
        client_name: 'CLIENTE PRUEBA',
        date: '2026-12-31',
        amount: 50,
        currency: 'COP',
        amount_currency: 200000,
        exchange_rate: 4000,
      },
      { supplierId: 'sup-m', mayorClientName: 'CLIENTE DETAL', mayorAccountId: 'may-cop', mayorAmountCurrency: 200000 }
    );
  }

  it('baja la deuda del cliente sin subir cuentas de Detal y anota los abonos enlazados', () => {
    abonar();
    expect(deudaDetal()).toBe(-50);
    expect(bal('detal', 'det-usd')).toBe(1000);
    expect(deudaProveedor()).toBe(-50);
    expect(bal('mayor', 'may-cop')).toBe(200000);
    expect(deudaCliente()).toBe(-50);
  });

  it('al anular desde Detal o desde el Mayor se deshace todo', async () => {
    const a = abonar();
    await StorageService.deleteDebtPayment(a.id, 'detal');
    expect(deudaDetal()).toBe(0);
    expect(deudaProveedor()).toBe(0);
    expect(bal('mayor', 'may-cop')).toBe(0);

    const b = abonar();
    await expect(StorageService.deleteSupplierPayment(supplierPaymentIdForAbono(b.id), 'detal')).rejects.toThrow();
    await StorageService.deleteDebtPayment(mayorDebtPaymentIdFor(supplierPaymentIdForAbono(b.id)), 'mayor');
    expect(StorageService.getDebtPayments('detal')).toHaveLength(0);
    expect(deudaDetal()).toBe(0);
    expect(deudaProveedor()).toBe(0);
    expect(deudaCliente()).toBe(0);
  });
});

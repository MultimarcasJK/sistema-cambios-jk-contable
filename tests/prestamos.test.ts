import { beforeEach, describe, expect, it, vi } from 'vitest';

// Supabase falso: guarda los préstamos subidos y deja que las cuentas suban sus cambios
const fake = vi.hoisted(() => ({ prestamos: [] as any[], remote: [] as any[] }));
vi.mock('../src/lib/supabase-sync', () => {
  const proxy = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === 'fetchPrestamos') return async () => fake.prestamos.map((p) => JSON.parse(JSON.stringify(p)));
        if (prop === 'upsertPrestamo')
          return async (p: any) => {
            fake.prestamos = [JSON.parse(JSON.stringify(p)), ...fake.prestamos.filter((x) => x.id !== p.id)];
            return true;
          };
        if (prop === 'addToAccountBalance')
          return async (id: string, _m: any, delta: number) => {
            const row = fake.remote.find((r) => r.id === id);
            if (!row) return 'missing';
            row.current_balance = Number((row.current_balance + delta).toFixed(4));
            return row.current_balance;
          };
        if (prop === 'fetchAccounts') return async () => fake.remote.map((a) => ({ ...a }));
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
import { cuotaDelMes, cuotasRestantes, estadoCuotas, estadoDeCuentaPrestamo, interesSugerido, saldoPrestamo, totalesPorMoneda, unirPrestamos } from '@/lib/prestamos';
import { Prestamo } from '@/types';

const MODE = 'mayor' as const;
const TODAY = new Date().toLocaleDateString('en-CA');
const banco = { id: 'B1', name: 'BANCO', bank_name: 'B', currency: 'USD', type: 'banco', responsible: '', current_balance: 1000,
  initial_balance: 1000, is_active: true, created_at: '2026-10-01T00:00:00Z' };
const bancoBs = { id: 'B2', name: 'BANCO BS', bank_name: 'B', currency: 'VES', type: 'banco', responsible: '', current_balance: 100000,
  initial_balance: 100000, is_active: true, created_at: '2026-10-01T00:00:00Z' };
const saldo = (id: string) => StorageService.getAccounts(MODE).find((a) => a.id === id)!.current_balance;
const settle = () => new Promise((r) => setTimeout(r, 20));

const nuevoCarro = () =>
  StorageService.savePrestamo(
    { name: 'CARRO', tipo: 'carro', currency: 'USD', saldo_inicial: 5000, fecha_inicio: '2026-10-01', cuota: 300, dia_pago: 15,
      total_cuotas: 24, cuotas_pagadas_antes: 4, account_id: 'B1', is_active: true },
    MODE
  );

beforeEach(async () => {
  await settle();
  localStorage.clear();
  setActor({ id: 'u1', email: 'admin@test', rol: 'ADMIN' });
  localStorage.setItem(StorageService.getAccountsKey(MODE), JSON.stringify([{ ...banco }, { ...bancoBs }]));
  fake.remote = [{ ...banco }, { ...bancoBs }];
  fake.prestamos = [];
});

describe('préstamos y tarjetas', () => {
  it('un pago baja la deuda con el capital y queda completo como gasto', () => {
    const p = nuevoCarro();
    StorageService.addPrestamoMovimiento(p.id, { date: TODAY, tipo: 'pago', capital: 250, account_id: 'B1', monto_cuenta: 250,
      interes_cuenta: 50, interes_usd: 50, es_cuota: true }, MODE);
    const guardado = StorageService.getPrestamos(MODE)[0];
    expect(saldoPrestamo(guardado)).toBe(4750);
    expect(saldo('B1')).toBe(700); // 250 de capital + 50 de intereses
    const gastos = StorageService.getExpenses(MODE);
    expect(gastos).toHaveLength(1);
    expect(gastos[0].amount).toBe(300); // capital + intereses
    expect(gastos[0].concept).toBe('CREDITOS: CARRO');
    expect(gastos[0].account_id).toBe('B1');
    expect(cuotasRestantes(guardado)).toBe(19); // 24 - 4 antes - 1 ahora
  });

  it('anular un pago devuelve el dinero, quita el gasto y la deuda vuelve', async () => {
    const p = nuevoCarro();
    const mv = StorageService.addPrestamoMovimiento(p.id, { date: TODAY, tipo: 'pago', capital: 250, account_id: 'B1', monto_cuenta: 250,
      interes_cuenta: 50, interes_usd: 50 }, MODE);
    await StorageService.anularPrestamoMovimiento(p.id, mv.id, MODE);
    expect(saldo('B1')).toBe(1000);
    expect(StorageService.getExpenses(MODE)).toHaveLength(0);
    expect(saldoPrestamo(StorageService.getPrestamos(MODE)[0])).toBe(5000);
  });

  it('desembolso: entra a la cuenta y sube la deuda; un cargo sube la deuda sin mover cuentas', () => {
    const p = StorageService.savePrestamo({ name: 'PRESTAMO BANCO', tipo: 'banco', currency: 'USD', saldo_inicial: 0, fecha_inicio: TODAY, is_active: true }, MODE);
    StorageService.addPrestamoMovimiento(p.id, { date: TODAY, tipo: 'desembolso', capital: 2000, account_id: 'B1', monto_cuenta: 2000 }, MODE);
    StorageService.addPrestamoMovimiento(p.id, { date: TODAY, tipo: 'cargo', capital: 30, cargo_tipo: 'interes', account_id: 'B1', monto_cuenta: 30 }, MODE);
    expect(saldo('B1')).toBe(3000);
    expect(saldoPrestamo(StorageService.getPrestamos(MODE)[0])).toBe(2030);
  });

  it('pago desde una cuenta en bolívares: baja la deuda en USD y saca los Bs', () => {
    const p = nuevoCarro();
    StorageService.addPrestamoMovimiento(p.id, { date: TODAY, tipo: 'pago', capital: 300, account_id: 'B2', monto_cuenta: 30000 }, MODE);
    expect(saldo('B2')).toBe(70000);
    expect(saldoPrestamo(StorageService.getPrestamos(MODE)[0])).toBe(4700);
  });

  it('no deja borrar un crédito con pagos que movieron cuentas', () => {
    const p = nuevoCarro();
    StorageService.addPrestamoMovimiento(p.id, { date: TODAY, tipo: 'pago', capital: 100, account_id: 'B1', monto_cuenta: 100 }, MODE);
    expect(StorageService.deletePrestamo(p.id, MODE)).toBe(false);
    const t = StorageService.savePrestamo({ name: 'TDC', tipo: 'tdc', currency: 'USD', saldo_inicial: 100, fecha_inicio: TODAY, is_active: true }, MODE);
    expect(StorageService.deletePrestamo(t.id, MODE)).toBe(true);
    expect(StorageService.getPrestamos(MODE).map((x) => x.name)).toEqual(['CARRO']);
  });

  it('el libro contable cuadra: las cuentas coinciden y cada asiento está balanceado', () => {
    const p = nuevoCarro();
    StorageService.addPrestamoMovimiento(p.id, { date: TODAY, tipo: 'pago', capital: 250, account_id: 'B1', monto_cuenta: 250,
      interes_cuenta: 50, interes_usd: 50 }, MODE);
    StorageService.addPrestamoMovimiento(p.id, { date: TODAY, tipo: 'pago', capital: 300, account_id: 'B2', monto_cuenta: 30000 }, MODE);
    StorageService.addPrestamoMovimiento(p.id, { date: TODAY, tipo: 'cargo', capital: 20, cargo_tipo: 'interes' }, MODE);
    const libro = buildLedger(StorageService.getLedgerSources());
    libro.cuadre.forEach((c) => expect(c.diferencia).toBe(0));
    libro.asientos.forEach((e) => expect(entryIsBalanced(e)).toBe(true));
    const pasivo = libro.asientos
      .flatMap((e) => e.lineas)
      .filter((l) => l.cuenta === 'PRESTAMOS')
      .reduce((s, l) => s + l.haber - l.debe, 0);
    expect(pasivo).toBe(5000 - 250 - 300 + 20);
    // Cada pago entra completo como gasto, y una sola vez
    const gastoCreditos = libro.asientos.flatMap((e) => e.lineas).filter((l) => l.cuenta === 'GTO_CREDITOS');
    expect(gastoCreditos.filter((l) => l.moneda === 'USD').reduce((s, l) => s + l.debe, 0)).toBe(300);
    expect(gastoCreditos.filter((l) => l.moneda === 'VES').reduce((s, l) => s + l.debe, 0)).toBe(30000);
  });

  it('se sube a Supabase y otro equipo lo descarga con sus pagos', async () => {
    const p = nuevoCarro();
    StorageService.addPrestamoMovimiento(p.id, { date: TODAY, tipo: 'pago', capital: 300, account_id: 'B1', monto_cuenta: 300 }, MODE);
    await settle();
    localStorage.setItem(StorageService.getPrestamosKey(MODE), '[]');
    await StorageService.syncFromSupabaseAhora(MODE, new Set(['Prestamos'] as any));
    const bajado = StorageService.getPrestamos(MODE);
    expect(bajado).toHaveLength(1);
    expect(saldoPrestamo(bajado[0])).toBe(4700);
  });
});

describe('lógica de cuotas y unión', () => {
  const base: Prestamo = {
    id: 'p1', name: 'X', tipo: 'carro', currency: 'USD', saldo_inicial: 1000, fecha_inicio: '2026-01-01', cuota: 100, dia_pago: 10,
    movimientos: [], is_active: true, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  };

  it('estado de la cuota del mes', () => {
    expect(cuotaDelMes(base, '2026-12', '2026-12-01').estado).toBe('pendiente');
    expect(cuotaDelMes(base, '2026-12', '2026-12-07').estado).toBe('por_vencer');
    expect(cuotaDelMes(base, '2026-12', '2026-12-11').estado).toBe('vencida');
    const pagado = { ...base, movimientos: [{ id: 'm', date: '2026-12-09', tipo: 'pago' as const, capital: 100, created_at: '', updated_at: '' }] };
    expect(cuotaDelMes(pagado, '2026-12', '2026-12-11').estado).toBe('pagada');
    expect(cuotaDelMes({ ...base, saldo_inicial: 0 }, '2026-12', '2026-12-11').estado).toBe('saldado');
  });

  it('totales por moneda solo con saldo pendiente', () => {
    expect(totalesPorMoneda([base, { ...base, id: 'p2', currency: 'VES', saldo_inicial: 500 }, { ...base, id: 'p3', saldo_inicial: 0 }])).toEqual({ USD: 1000, VES: 500 });
  });

  it('dos equipos con pagos distintos: se juntan los dos', () => {
    const mv = (id: string, ts: string) => ({ id, date: '2026-12-01', tipo: 'pago' as const, capital: 100, created_at: ts, updated_at: ts });
    const local = { ...base, movimientos: [mv('a', '2026-12-01T10:00:00Z')], updated_at: '2026-12-01T10:00:00Z' };
    const remoto = { ...base, movimientos: [mv('b', '2026-12-01T11:00:00Z')], updated_at: '2026-12-01T11:00:00Z' };
    const { merged, subir } = unirPrestamos([local], [remoto]);
    expect(merged[0].movimientos.map((m) => m.id).sort()).toEqual(['a', 'b']);
    expect(saldoPrestamo(merged[0])).toBe(800);
    expect(subir).toHaveLength(1);
    // Si el local no trae nada nuevo, no se vuelve a subir
    expect(unirPrestamos([remoto], [remoto]).subir).toHaveLength(0);
  });

  it('estado de cuenta: deuda corrida y filtro por fechas', () => {
    const mv = (id: string, date: string, tipo: 'pago' | 'cargo', capital: number, extra: object = {}) =>
      ({ id, date, tipo, capital, created_at: date + 'T10:00:00Z', updated_at: date + 'T10:00:00Z', ...extra });
    const p = { ...base, movimientos: [
      mv('c', '2026-03-10', 'pago', 100, { interes_cuenta: 15 }),
      mv('a', '2026-01-10', 'pago', 100, { interes_cuenta: 20 }),
      mv('b', '2026-02-05', 'cargo', 50),
      mv('x', '2026-02-20', 'pago', 999, { anulado: true }),
    ] };
    const todo = estadoDeCuentaPrestamo(p);
    expect(todo.filas.map((f) => f.saldo)).toEqual([1000, 900, 950, 850]);
    expect(todo.saldoFinal).toBe(850);
    const feb = estadoDeCuentaPrestamo(p, '2026-02-01', '2026-03-31');
    expect(feb.saldoAnterior).toBe(900);
    expect(feb.filas.map((f) => f.id)).toEqual(['b', 'c']);
    expect(feb.totalCargos).toBe(50);
    expect(feb.totalAbonos).toBe(100);
    expect(feb.totalIntereses).toBe(15);
    expect(feb.saldoFinal).toBe(850);
  });

  it('cuotas atrasadas de varios meses: sep a dic sin pagar', () => {
    const atrasado = { ...base, dia_pago: 10, pendiente_desde: '2026-09', created_at: '2026-12-14T15:00:00Z' };
    const e = estadoCuotas(atrasado, '2026-12-14');
    expect(e.estado).toBe('vencida');
    expect(e.atrasadas).toEqual(['2026-09', '2026-10', '2026-11', '2026-12']);
    expect(e.vence).toBe('2026-09-10');
    expect(e.montoAtrasado).toBe(400);
    // Antes del día 10 de diciembre, la de diciembre todavía no está vencida
    const antes = estadoCuotas(atrasado, '2026-12-05');
    expect(antes.atrasadas).toEqual(['2026-09', '2026-10', '2026-11']);
    expect(antes.montoPorPagar).toBe(400);
    // Dos pagos cubren septiembre y octubre
    const pago = (id: string) => ({ id, date: '2026-12-14', tipo: 'pago' as const, capital: 100, created_at: '', updated_at: '' });
    const conPagos = { ...atrasado, movimientos: [pago('a'), pago('b')] };
    expect(estadoCuotas(conPagos, '2026-12-14').atrasadas).toEqual(['2026-11', '2026-12']);
    // Pagando las cuatro queda al día
    const alDia = { ...atrasado, movimientos: ['a', 'b', 'c', 'd'].map(pago) };
    expect(estadoCuotas(alDia, '2026-12-14').estado).toBe('pagada');
  });

  it('sin atraso indicado solo cuenta desde que se anotó el crédito', () => {
    const nuevo = { ...base, dia_pago: 20, created_at: '2026-12-14T15:00:00Z', fecha_inicio: '2024-01-01' };
    const e = estadoCuotas(nuevo, '2026-12-14');
    expect(e.atrasadas).toEqual([]);
    expect(e.estado).toBe('pendiente');
    expect(estadoCuotas(nuevo, '2026-12-16').estado).toBe('por_vencer');
  });

  it('interés sugerido: saldo × tasa anual ÷ 12', () => {
    expect(interesSugerido({ ...base, saldo_inicial: 7238.31, tasa_anual: 15.6 })).toBe(94.1);
    expect(interesSugerido({ ...base, tasa_anual: undefined })).toBe(0);
    expect(interesSugerido({ ...base, saldo_inicial: 0, tasa_anual: 20 })).toBe(0);
  });
});

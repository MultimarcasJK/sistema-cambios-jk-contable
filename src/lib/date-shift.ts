'use client';

import { AppMode, DebtPayment, Expense, TransactionDetal, TransactionMayor } from '@/types';
import { StorageService } from '@/lib/storage';
import { SupabaseSyncService } from '@/lib/supabase-sync';
import { AuditService } from '@/lib/audit';

export type ShiftableKind = 'abono' | 'venta_detal' | 'venta_mayor' | 'gasto';

export interface DateShiftCandidate {
  key: string;
  kind: ShiftableKind;
  kindLabel: string;
  id: string;
  date: string;
  who: string;
  amountLabel: string;
  createdAt: string;
}

function isIsoDate(d: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(d);
}

function setAbonoPendingFlag(id: string, mode: AppMode, pending: boolean): void {
  if (typeof window === 'undefined') return;
  const key = `cambiosjk_${mode}_abonos_pendientes_v1`;
  try {
    const raw = localStorage.getItem(key);
    const list: string[] = raw ? JSON.parse(raw) : [];
    const set = new Set(Array.isArray(list) ? list.filter(Boolean) : []);
    if (pending) set.add(id);
    else set.delete(id);
    localStorage.setItem(key, JSON.stringify(Array.from(set)));
  } catch {
    // ignorar
  }
}

function writeList<T>(key: string, items: T[]): void {
  if (typeof window === 'undefined') return;
  localStorage.setItem(key, JSON.stringify(items));
}

/**
 * Cambia únicamente la fecha (YYYY-MM-DD) de un abono, venta o gasto en localStorage y Supabase.
 * No toca saldos de cuentas ni deudas porque los montos, tasas, cliente y cuentas no cambian.
 */
export function changeMovementDate(
  kind: ShiftableKind,
  id: string,
  newDate: string,
  mode?: AppMode
): Promise<boolean> {
  const m = mode || StorageService.getAppMode();
  if (!isIsoDate(newDate)) {
    throw new Error('Selecciona una fecha válida (AAAA-MM-DD).');
  }
  StorageService.assertDayOpen(newDate, m, 'mover un registro a esa fecha');

  if (kind === 'abono') {
    const all = StorageService.getDebtPayments(m);
    const cur = all.find((p) => p.id === id);
    if (!cur) return Promise.resolve(false);
    if (cur.date === newDate) return Promise.resolve(true);
    StorageService.assertDayOpen(cur.date, m, 'cambiar la fecha de un abono');

    const updated: DebtPayment = { ...cur, date: newDate };
    writeList(
      StorageService.getDebtPaymentsKey(m),
      all.map((p) => (p.id === id ? updated : p))
    );
    setAbonoPendingFlag(id, m, true);
    AuditService.log({
      mode: m,
      action: 'editar',
      entity: 'abono_cliente',
      entityId: id,
      summary: `Fecha de abono (${cur.client_name} · $${cur.amount}) cambiada de ${cur.date} a ${newDate}`,
      data: { antes: cur.date, despues: newDate },
    });
    return SupabaseSyncService.upsertDebtPayment(updated, m)
      .then((ok) => {
        if (ok) setAbonoPendingFlag(id, m, false);
        return ok;
      })
      .catch(() => false);
  }

  if (kind === 'venta_detal') {
    const all = StorageService.getTransactionsDetal(m);
    const cur = all.find((t) => t.id === id);
    if (!cur) return Promise.resolve(false);
    if (cur.date === newDate) return Promise.resolve(true);
    StorageService.assertDayOpen(cur.date, m, 'cambiar la fecha de una venta');

    const updated: TransactionDetal = { ...cur, date: newDate };
    writeList(
      StorageService.getTransactionsDetalKey(m),
      all.map((t) => (t.id === id ? updated : t))
    );
    AuditService.log({
      mode: m,
      action: 'editar',
      entity: 'venta_detal',
      entityId: id,
      summary: `Fecha de venta Cripto/Dólar (${cur.client_name}) cambiada de ${cur.date} a ${newDate}`,
      data: { antes: cur.date, despues: newDate },
    });
    return SupabaseSyncService.upsertTransactionDetal(updated, m)
      .then(() => true)
      .catch(() => false);
  }

  if (kind === 'venta_mayor') {
    const all = StorageService.getTransactionsMayor(m);
    const cur = all.find((t) => t.id === id);
    if (!cur) return Promise.resolve(false);
    if (cur.date === newDate) return Promise.resolve(true);
    StorageService.assertDayOpen(cur.date, m, 'cambiar la fecha de una venta');

    const updated: TransactionMayor = { ...cur, date: newDate };
    writeList(
      StorageService.getTransactionsMayorKey(m),
      all.map((t) => (t.id === id ? updated : t))
    );
    AuditService.log({
      mode: m,
      action: 'editar',
      entity: 'venta_mayor',
      entityId: id,
      summary: `Fecha de venta Regional (${cur.client_name}) cambiada de ${cur.date} a ${newDate}`,
      data: { antes: cur.date, despues: newDate },
    });
    return SupabaseSyncService.upsertTransactionMayor(updated, m)
      .then(() => true)
      .catch(() => false);
  }

  // kind === 'gasto'
  const all = StorageService.getExpenses(m);
  const cur = all.find((e) => e.id === id);
  if (!cur) return Promise.resolve(false);
  if (cur.date === newDate) return Promise.resolve(true);
  StorageService.assertDayOpen(cur.date, m, 'cambiar la fecha de un gasto/ingreso');

  const updated: Expense = { ...cur, date: newDate };
  writeList(
    StorageService.getExpensesKey(m),
    all.map((e) => (e.id === id ? updated : e))
  );
  AuditService.log({
    mode: m,
    action: 'editar',
    entity: 'gasto_ingreso',
    entityId: id,
    summary: `Fecha de ${cur.type} (${cur.description}) cambiada de ${cur.date} a ${newDate}`,
    data: { antes: cur.date, despues: newDate },
  });
  return SupabaseSyncService.upsertExpense(updated, m)
    .then(() => true)
    .catch(() => false);
}

export function listMovementsByDate(date: string, mode: AppMode): DateShiftCandidate[] {
  const out: DateShiftCandidate[] = [];

  StorageService.getDebtPayments(mode)
    .filter((p) => p && p.date === date)
    .forEach((p) => {
      const curr = p.currency || 'USD';
      const amtStr =
        curr === 'USD' || curr === 'USDT'
          ? `+$${Number(p.amount || 0).toFixed(2)} ${curr}`
          : `+${Number(p.amount_currency || p.amount || 0).toLocaleString()} ${curr} ($${Number(p.amount || 0).toFixed(2)})`;
      out.push({
        key: `abono:${p.id}`,
        kind: 'abono',
        kindLabel: 'Abono',
        id: p.id,
        date: p.date,
        who: p.client_name,
        amountLabel: amtStr,
        createdAt: p.created_at || '',
      });
    });

  StorageService.getTransactionsDetal(mode)
    .filter((t) => t && t.date === date)
    .forEach((t) => {
      out.push({
        key: `venta_detal:${t.id}`,
        kind: 'venta_detal',
        kindLabel: 'Venta Cripto/Dólar',
        id: t.id,
        date: t.date,
        who: t.client_name,
        amountLabel: `${Number(t.usdt_amount || 0).toLocaleString()} USDT → $${Number(t.total_to_pay || 0).toFixed(2)}`,
        createdAt: t.created_at || '',
      });
    });

  StorageService.getTransactionsMayor(mode)
    .filter((t) => t && t.date === date)
    .forEach((t) => {
      out.push({
        key: `venta_mayor:${t.id}`,
        kind: 'venta_mayor',
        kindLabel: `Venta ${t.currency || 'Regional'}`,
        id: t.id,
        date: t.date,
        who: t.client_name,
        amountLabel: `${Number(t.amount_ves || 0).toLocaleString()} ${t.currency || 'VES'} → $${Number(t.total_to_pay || 0).toFixed(2)}`,
        createdAt: t.created_at || '',
      });
    });

  StorageService.getExpenses(mode)
    .filter((e) => e && e.date === date)
    .forEach((e) => {
      out.push({
        key: `gasto:${e.id}`,
        kind: 'gasto',
        kindLabel: e.type === 'ingreso' ? 'Ingreso' : 'Gasto',
        id: e.id,
        date: e.date,
        who: e.description,
        amountLabel: `${Number(e.amount || 0).toLocaleString()} ${e.currency || 'USD'}`,
        createdAt: e.created_at || '',
      });
    });

  return out.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}

export async function bulkShiftMovementsDate(
  items: Array<{ kind: ShiftableKind; id: string }>,
  newDate: string,
  mode: AppMode
): Promise<{ moved: number; failed: number }> {
  let moved = 0;
  let failed = 0;
  for (const item of items) {
    const ok = await changeMovementDate(item.kind, item.id, newDate, mode);
    if (ok) moved++;
    else failed++;
  }
  return { moved, failed };
}

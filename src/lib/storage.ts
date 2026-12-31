import { VIA_MAYOR, isViaMayor, isLinkedViaMayor, mayorTxIdFor, purchaseIdFor, detalTxIdFromMayorTx, usdFromAmount, COBRO_MAYOR, isCobroMayor, supplierPaymentIdFor, detalTxIdFromSupplierPayment, mayorDebtPaymentIdFor, supplierPaymentIdFromDebtPayment, supplierPaymentIdForAbono, debtPaymentIdFromSupplierPayment } from './via-mayor';
import {
  Account,
  TransactionDetal,
  TransactionMayor,
  BalanceTransfer,
  Expense,
  Currency,
  DailyClosure,
  DailyReport,
  AccountSnapshot,
  DebtorSnapshot,
  Debtor,
  DebtPayment,
  Client,
  Supplier,
  SupplierPurchase,
  SupplierPayment,
  Employee,
  PayrollPayment,
  ServiceExpense,
  AppMode,
  BalanceAdjustment,
  Remesa,
  RemesaEstado,
  RemesaMetodoPago,
  Remitente,
  Beneficiario,
  GastoFijo,
  Prestamo,
  PrestamoMovimiento,
} from '@/types';
import {
  INITIAL_ACCOUNTS,
  INITIAL_ACCOUNTS_DETAL,
  INITIAL_ACCOUNTS_MAYOR,
  INITIAL_DEBTORS,
  INITIAL_CLIENTS,
  INITIAL_CLIENTS_DETAL,
  INITIAL_CLIENTS_MAYOR,
  INITIAL_SUPPLIERS,
  INITIAL_SUPPLIERS_DETAL,
  INITIAL_SUPPLIERS_MAYOR,
} from './initial-data';
import { SupabaseSyncService } from './supabase-sync';
import { commissionOutOfAccount } from './commission';
import { AuditService } from './audit';
import { lineaCuadra } from './daily-report';
import { recordTime } from './order';
import { isActorAdmin, getActor } from './actor';
import { isIncognito } from './incognito';
import { unirGastosFijos } from './gastos-fijos';
import { unirPrestamos, movimientosActivos, saldoPrestamo } from './prestamos';
import type { LedgerSources } from './ledger';
import {
  DebtorOutboxEntry,
  DebtorOutboxOp,
  DebtorTombstones,
  addDebtorTombstone,
  emptyTombstones,
  enqueueDebtorOp,
  isDebtorSuppressed,
  lastActivityByName,
  mergeRemoteDebtors,
  normalizeDebtorName,
  getManualDebt,
  withManualEntry,
  findLostDebts,
  LostDebtCandidate,
  pendingUpsertIds,
} from './debtor-sync';
import { localDateStr, localDateOf } from './dates';

let activeAppMode: AppMode = 'detal';

function getFromStorage<T>(key: string, defaultValue: T): T {
  if (typeof window === 'undefined') return defaultValue;
  try {
    const item = localStorage.getItem(key);
    return item ? JSON.parse(item) : defaultValue;
  } catch (err) {
    console.error('Error reading ' + key + ' from storage:', err);
    return defaultValue;
  }
}

function saveToStorage<T>(key: string, value: T): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    console.error('Error saving ' + key + ' to storage:', err);
  }
}

// Cuentas cambiadas aquí que Supabase todavía no confirmó. Mientras estén pendientes,
// la sincronización no las pisa con la copia vieja de Supabase (si no, un saldo recién
// guardado volvía al valor anterior) y se vuelven a enviar.
const PENDING_ACCOUNTS_KEY = 'cambiosjk_pending_accounts_v1';

function getPendingAccounts(): Record<string, number> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = localStorage.getItem(PENDING_ACCOUNTS_KEY);
    const obj = raw ? JSON.parse(raw) : {};
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

function setPendingAccounts(map: Record<string, number>): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(PENDING_ACCOUNTS_KEY, JSON.stringify(map));
  } catch {
    // sin espacio: se pierde solo la marca, el dato ya quedó guardado
  }
}

function isAccountPending(mode: AppMode, id: string): boolean {
  return getPendingAccounts()[mode + ':' + id] !== undefined;
}

// Momento del último cambio local de cada cuenta (en esta pestaña). Una descarga que empezó
// antes de ese cambio trae la copia vieja aunque Supabase ya haya confirmado el guardado,
// así que no puede pisarla (si no, una compra o venta recién anotada desaparecía del saldo).
const accountLocalChangeAt = new Map<string, number>();

function changedLocallySince(mode: AppMode, id: string, since: number): boolean {
  const at = accountLocalChangeAt.get(mode + ':' + id);
  return at !== undefined && at >= since;
}

// Los guardados de una misma cuenta salen en fila, uno detrás del otro, y cada uno manda el saldo
// MÁS NUEVO de aquí. Antes salían a la vez: en un pago a proveedor con comisión, el guardado de la
// comisión (saldo − comisión) podía llegar a Supabase DESPUÉS del del pago (saldo − comisión − pago)
// y dejar allá el saldo sin el pago; luego la descarga lo traía de vuelta y el pago "no restaba".
const accountPushChain = new Map<string, Promise<void>>();
let accountPushSeq = 0;

function latestLocalAccount(account: Account, mode: AppMode): Account {
  const list = getFromStorage<Account[]>('cambiosjk_' + mode + '_accounts_v2', []) || [];
  return list.find((a) => a && a.id === account.id) || account;
}

function chainAccountPush(key: string, job: () => Promise<void>): Promise<void> {
  const prev = accountPushChain.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(job);
  accountPushChain.set(key, next);
  next.finally(() => {
    if (accountPushChain.get(key) === next) accountPushChain.delete(key);
  }).catch(() => {});
  return next;
}

// Movimientos de saldo (pagos, gastos, ventas…) que Supabase todavía no sumó, por cuenta.
// Antes cada movimiento subía el saldo COMPLETO de este equipo: si otro equipo tenía la cuenta
// con un saldo viejo y anotaba algo, subía su saldo y borraba el movimiento de este (por ejemplo,
// un pago de gasto fijo que "no se descontaba"). Ahora se sube solo el monto del movimiento.
const PENDING_DELTAS_KEY = 'cambiosjk_pending_balance_deltas_v1';

function getPendingDeltas(): Record<string, number> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = localStorage.getItem(PENDING_DELTAS_KEY);
    const obj = raw ? JSON.parse(raw) : {};
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

function addPendingDelta(key: string, delta: number): void {
  if (typeof window === 'undefined') return;
  const map = getPendingDeltas();
  const v = Number(((Number(map[key]) || 0) + delta).toFixed(4));
  if (Math.abs(v) < 0.00005) delete map[key];
  else map[key] = v;
  try {
    localStorage.setItem(PENDING_DELTAS_KEY, JSON.stringify(map));
  } catch {
    // sin espacio: se pierde solo la marca
  }
}

function pendingDeltaOf(mode: AppMode, id: string): number {
  return Number(getPendingDeltas()[mode + ':' + id]) || 0;
}

function setLocalBalance(mode: AppMode, id: string, balance: number): void {
  const key = 'cambiosjk_' + mode + '_accounts_v2';
  const list = getFromStorage<Account[]>(key, []) || [];
  saveToStorage(
    key,
    list.map((a) => (a && a.id === id ? { ...a, current_balance: Number(balance.toFixed(4)) } : a))
  );
}

// Sube a Supabase los movimientos pendientes de una cuenta, sumándolos al saldo que tiene allá
function pushBalanceDelta(accountId: string, mode: AppMode): Promise<void> {
  const key = mode + ':' + accountId;
  accountLocalChangeAt.set(key, Date.now());
  return chainAccountPush(key, async () => {
    const d = pendingDeltaOf(mode, accountId);
    if (Math.abs(d) < 0.00005) return;
    const res = await SupabaseSyncService.addToAccountBalance(accountId, mode, d);
    if (typeof res !== 'number' && res !== 'missing') return; // queda pendiente; se reintenta en la próxima sincronización
    if (res === 'missing') {
      // La cuenta aún no está en Supabase: se sube completa (ya incluye el movimiento)
      const acc = latestLocalAccount({ id: accountId } as Account, mode);
      if (!acc || !acc.name) return;
      const ok = await SupabaseSyncService.upsertAccount(acc, mode);
      if (ok) addPendingDelta(key, -d);
      return;
    }
    addPendingDelta(key, -d);
    // El saldo de aquí queda igual al de Supabase (que puede traer movimientos de otros equipos)
    // más lo que se anotó aquí mientras tanto y aún no sube.
    if (!isAccountPending(mode, accountId)) {
      setLocalBalance(mode, accountId, res + pendingDeltaOf(mode, accountId));
      accountLocalChangeAt.set(key, Date.now());
    }
  });
}

function pushAccount(account: Account, mode: AppMode): Promise<void> {
  const key = mode + ':' + account.id;
  const now = Date.now();
  accountPushSeq = (accountPushSeq + 1) % 1000;
  const stamp = now + accountPushSeq / 1000;
  accountLocalChangeAt.set(key, now);
  setPendingAccounts({ ...getPendingAccounts(), [key]: stamp });
  return chainAccountPush(key, async () => {
    // El saldo completo que se sube ya incluye los movimientos pendientes de ese momento
    const deltaIncluido = pendingDeltaOf(mode, account.id);
    const ok = await SupabaseSyncService.upsertAccount(latestLocalAccount(account, mode), mode);
    if (!ok) return;
    if (Math.abs(deltaIncluido) >= 0.00005) addPendingDelta(key, -deltaIncluido);
    const map = getPendingAccounts();
    // Si hubo otro cambio mientras tanto, queda pendiente hasta que ese también llegue
    if (map[key] === stamp) {
      delete map[key];
      setPendingAccounts(map);
    }
  });
}

// Lo mismo para la deuda de cada proveedor: si el guardado en Supabase no se confirmó, o si la
// deuda cambió aquí mientras se descargaban los proveedores, la copia descargada no la pisa.
const PENDING_SUPPLIERS_KEY = 'cambiosjk_pending_suppliers_v1';
// Fila "marca" en {modo}_proveedores que avisa a todos los equipos que un proveedor borrado se recuperó
const SUPPLIER_RESTORED_PREFIX = 'sup-restaurado-';

export interface DeletedSupplierInfo {
  id: string;
  name: string;
  compras: number;
  pagos: number;
  remesas: number;
  lastDate: string;
}
const supplierLocalChangeAt = new Map<string, number>();

function getPendingSuppliers(): Record<string, number> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = localStorage.getItem(PENDING_SUPPLIERS_KEY);
    const obj = raw ? JSON.parse(raw) : {};
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

function setPendingSuppliers(map: Record<string, number>): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(PENDING_SUPPLIERS_KEY, JSON.stringify(map));
  } catch {
    // sin espacio: se pierde solo la marca, el dato ya quedó guardado
  }
}

function supplierKeptLocally(mode: AppMode, id: string, since: number): boolean {
  const key = mode + ':' + id;
  if (getPendingSuppliers()[key] !== undefined) return true;
  const at = supplierLocalChangeAt.get(key);
  return at !== undefined && at >= since;
}

function pushSupplier(supplier: Supplier, mode: AppMode): Promise<void> {
  const key = mode + ':' + supplier.id;
  const stamp = Date.now();
  supplierLocalChangeAt.set(key, stamp);
  setPendingSuppliers({ ...getPendingSuppliers(), [key]: stamp });
  return SupabaseSyncService.upsertSupplier(supplier, mode).then((ok) => {
    if (!ok) return;
    const map = getPendingSuppliers();
    if (map[key] === stamp) {
      delete map[key];
      setPendingSuppliers(map);
    }
  });
}

const DELETED_IDS_KEY = 'cambiosjk_deleted_ids_v1';

function getDeletedIds(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = localStorage.getItem(DELETED_IDS_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

function markAsDeleted(id: string): void {
  if (typeof window === 'undefined' || !id) return;
  try {
    const set = getDeletedIds();
    set.add(id);
    const arr = Array.from(set).slice(-500);
    localStorage.setItem(DELETED_IDS_KEY, JSON.stringify(arr));
  } catch (err) {
    console.error('Error recording deleted id:', err);
  }
}

function unmarkDeleted(id: string): void {
  if (typeof window === 'undefined' || !id) return;
  try {
    const set = getDeletedIds();
    if (set.has(id)) {
      set.delete(id);
      localStorage.setItem(DELETED_IDS_KEY, JSON.stringify(Array.from(set)));
    }
  } catch {}
}

function isDeleted(id: string): boolean {
  if (!id) return false;
  return getDeletedIds().has(id);
}

// Clientes borrados a mano. Al borrar se deja en Supabase una fila "marca" con el mismo nombre
// (id cli-borrado-NOMBRE). Así ningún equipo lo vuelve a crear desde Deudores ni deja pasar otra
// copia con otro id, sin tocar la tabla. La marca nunca se muestra; si el cliente se registra
// de nuevo a mano, la marca se quita.
const CLIENT_TOMB_PREFIX = 'cli-borrado-';

function normClientName(name: string | undefined | null): string {
  return (name || '').trim().toUpperCase();
}

function clientTombId(name: string): string {
  return CLIENT_TOMB_PREFIX + normClientName(name).replace(/[^A-Z0-9]/g, '_');
}

function isClientTomb(c: Pick<Client, 'id'> | null | undefined): boolean {
  return !!c && (c.id || '').startsWith(CLIENT_TOMB_PREFIX);
}

// Filas que este dispositivo ya vio en Supabase. Si una de ellas desaparece de Supabase es
// porque otro dispositivo la borró: se quita aquí también en vez de volver a subirla
// (antes se "resucitaba" lo que otra computadora había borrado).
function getSeenRemote(storageKey: string): Set<string> {
  return new Set(getFromStorage<string[]>(storageKey + '_vistos_v1', []));
}

// Si este dispositivo todavía no tiene lista de "vistos" (primera vez con esta versión, o datos viejos),
// no puede saber si un registro que solo tiene él se borró en otra computadora. Solo vuelve a subir los
// recién creados; los viejos se dejan (así se resucitaron un traspaso y dos compras el 21/10).
const RECENT_LOCAL_MS = 2 * 60 * 60 * 1000;
function isRecentLocal(r: { id?: string; date?: string; created_at?: string }): boolean {
  return Date.now() - recordTime(r) < RECENT_LOCAL_MS;
}

function rememberSeenRemote(storageKey: string, seen: Set<string>, remoteIds: Set<string>): void {
  // Supabase devuelve como máximo 1000 filas: con listas así de largas no se puede saber qué se borró
  if (remoteIds.size >= 1000) return;
  let changed = false;
  remoteIds.forEach((id) => {
    if (!seen.has(id)) {
      seen.add(id);
      changed = true;
    }
  });
  if (changed) saveToStorage(storageKey + '_vistos_v1', Array.from(seen));
}

// Abonos creados en este dispositivo que Supabase todavía no confirmó. La sincronización
// los conserva y reintenta en vez de reemplazarlos por la lista remota, que aún no los tiene.
function getPendingDebtPaymentsKey(mode: AppMode): string {
  return 'cambiosjk_' + mode + '_abonos_pendientes_v1';
}

function getPendingDebtPaymentIds(mode: AppMode): Set<string> {
  const ids = getFromStorage<string[]>(getPendingDebtPaymentsKey(mode), []);
  return new Set(Array.isArray(ids) ? ids.filter(Boolean) : []);
}

function setDebtPaymentPending(id: string, mode: AppMode, pending: boolean): void {
  const ids = getPendingDebtPaymentIds(mode);
  if (pending === ids.has(id)) return;
  if (pending) ids.add(id);
  else ids.delete(id);
  saveToStorage(getPendingDebtPaymentsKey(mode), Array.from(ids));
}

function pushDebtPayment(payment: DebtPayment, mode: AppMode): void {
  setDebtPaymentPending(payment.id, mode, true);
  SupabaseSyncService.upsertDebtPayment(payment, mode)
    .then((ok) => {
      if (ok) setDebtPaymentPending(payment.id, mode, false);
    })
    .catch(() => {});
}

// Lápidas de deudores: propias de cada modo, con fecha y sin límite de tamaño, para que
// un borrado no se pierda cuando la lista genérica de IDs borrados supera 500 entradas.
// Hubo clientes guardados con su propio nombre en el campo teléfono (ej. "ALI UZ" → "ALI UZ")
export function isPhoneJustName(phone?: string | null, name?: string | null): boolean {
  const p = (phone || '').trim().toUpperCase();
  return p !== '' && p === (name || '').trim().toUpperCase();
}

function getDebtorTombstonesKey(mode: AppMode): string {
  return 'cambiosjk_' + mode + '_debtor_tombstones_v1';
}

function getDebtorTombstones(mode: AppMode): DebtorTombstones {
  if (typeof window === 'undefined') return emptyTombstones();
  const key = getDebtorTombstonesKey(mode);
  const stored = getFromStorage<DebtorTombstones | null>(key, null);
  if (stored && stored.ids && stored.names) return stored;

  // Migración única desde cambiosjk_deleted_ids_v1: se conservan los borrados anteriores
  // con la fecha de hoy, así lo nuevo que se registre después vuelve a aparecer.
  let migrated = emptyTombstones();
  const now = new Date().toISOString();
  getDeletedIds().forEach((entry) => {
    if (entry.startsWith('name:')) {
      migrated = addDebtorTombstone(migrated, undefined, entry.slice(5), now);
    } else if (entry.startsWith('deb')) {
      migrated = addDebtorTombstone(migrated, entry, undefined, now);
    }
  });
  saveToStorage(key, migrated);
  return migrated;
}

// `notBefore` permite fechar el borrado después del updated_at del deudor, por si el reloj
// del dispositivo que lo editó iba adelantado.
function recordDebtorDeletion(mode: AppMode, id: string | undefined, name?: string, notBefore = 0): void {
  const at = new Date(Math.max(Date.now(), notBefore)).toISOString();
  const next = addDebtorTombstone(getDebtorTombstones(mode), id, name, at);
  saveToStorage(getDebtorTombstonesKey(mode), next);
  if (id) markAsDeleted(id);
}

const DEBTOR_OUTBOX_KEY = 'cambiosjk_debtor_outbox_v1';

function getDebtorOutbox(): DebtorOutboxEntry[] {
  const queue = getFromStorage<DebtorOutboxEntry[]>(DEBTOR_OUTBOX_KEY, []);
  return Array.isArray(queue) ? queue.filter(Boolean) : [];
}

function queueDebtorRemote(op: DebtorOutboxOp): void {
  if (typeof window === 'undefined') return;
  const queue = getDebtorOutbox();
  const seq = queue.reduce((max, q) => Math.max(max, q.seq), 0) + 1;
  saveToStorage(DEBTOR_OUTBOX_KEY, enqueueDebtorOp(queue, op, seq));
}

let debtorFlushInFlight: Promise<void> | null = null;
let debtorFlushGeneration = 0;

// Envía a Supabase las operaciones pendientes de deudores, en orden. Lo que falla se queda
// en la cola y se reintenta en la próxima sincronización.
function flushDebtorOutbox(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  if (debtorFlushInFlight) {
    // Encadenar para que lo encolado durante el envío actual también salga
    return debtorFlushInFlight.then(() => flushDebtorOutbox());
  }
  const generation = ++debtorFlushGeneration;
  const run = (async () => {
    // Ceder un turno para que `debtorFlushInFlight` quede asignado antes de empezar
    await Promise.resolve();
    try {
      const snapshot = getDebtorOutbox();
      const done = new Set<number>();
      const blocked = new Set<string>();
      for (const entry of snapshot) {
        const key = entry.mode + ':' + entry.id;
        // Si falló una operación anterior del mismo deudor, no adelantar las siguientes
        if (blocked.has(key)) continue;
        const ok =
          entry.op === 'upsert'
            ? await SupabaseSyncService.upsertDebtor(entry.debtor, entry.mode).catch(() => false)
            : await SupabaseSyncService.deleteDebtor(entry.id, entry.mode, entry.name).catch(() => false);
        if (ok) done.add(entry.seq);
        else blocked.add(key);
      }
      if (done.size > 0) {
        saveToStorage(DEBTOR_OUTBOX_KEY, getDebtorOutbox().filter((q) => !done.has(q.seq)));
      }
    } finally {
      if (generation === debtorFlushGeneration) debtorFlushInFlight = null;
    }
  })();
  debtorFlushInFlight = run;
  return run;
}

// Descargas desde Supabase en curso / en cola, por modo (ver syncFromSupabase)
const syncEnCurso: Partial<Record<AppMode, Promise<void>>> = {};
const syncEnCola: Partial<Record<AppMode, Promise<void>>> = {};

export type SyncPart =
  | 'Adjustments' | 'AuditEntries' | 'Remesas' | 'Remitentes' | 'GastosFijos' | 'Prestamos' | 'Accounts' | 'Clients'
  | 'Suppliers' | 'Transfers' | 'Expenses' | 'Closures' | 'TransactionsDetal' | 'TransactionsMayor'
  | 'Debtors' | 'DebtPayments' | 'SupplierPurchases' | 'SupplierPayments' | 'Employees'
  | 'PayrollPayments' | 'ServiceExpenses';

// Qué descargar cuando Supabase avisa que cambió una tabla. Se incluyen las tablas que se mueven
// juntas (un gasto también mueve una cuenta, un abono mueve al deudor). null = no se conoce: todo.
export function syncPartsForTable(table: string): SyncPart[] | null {
  const t = (table || '').toLowerCase().replace(/^(detal|mayor)_/, '');
  const map: Record<string, SyncPart[]> = {
    cuentas: ['Accounts'],
    ajustes_saldo: ['Adjustments', 'Accounts'],
    clientes: ['Clients'],
    deudores: ['Debtors'],
    abonos_deudores: ['DebtPayments', 'Debtors', 'Accounts'],
    gastos_ingresos: ['Expenses', 'Accounts'],
    cambio_saldos: ['Transfers', 'Accounts'],
    cierres_diarios: ['Closures'],
    proveedores: ['Suppliers', 'SupplierPurchases', 'SupplierPayments'],
    compras_proveedores: ['Suppliers', 'SupplierPurchases', 'SupplierPayments', 'Accounts'],
    pagos_proveedores: ['Suppliers', 'SupplierPurchases', 'SupplierPayments', 'Accounts', 'Expenses'],
    ventas_cripto_dolar: ['TransactionsDetal', 'Debtors', 'Accounts'],
    ventas_regionales: ['TransactionsMayor', 'Debtors', 'Accounts'],
    remesas: ['Remesas', 'Accounts', 'Suppliers', 'SupplierPurchases', 'SupplierPayments'],
    remitentes: ['Remitentes'],
    gastos_fijos: ['GastosFijos'],
    prestamos: ['Prestamos', 'Accounts', 'Expenses'],
    empleados: ['Employees'],
    pagos_nomina: ['PayrollPayments', 'Employees', 'Accounts'],
    gastos_servicios: ['ServiceExpenses', 'Accounts'],
    auditoria: ['AuditEntries'],
  };
  return map[t] || null;
}

// Lo que sale de la cuenta de desembolso en un pago a proveedor, en la moneda de la cuenta
function supplierPaymentOutOfAccount(p: Pick<SupplierPayment, 'amount_usd' | 'amount_currency'>): number {
  return Number(p.amount_currency) > 0 ? Number(p.amount_currency) : Number(p.amount_usd) || 0;
}

export const StorageService = {
  getAppMode(): AppMode {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('cambiosjk_app_mode') as AppMode;
      if (saved === 'detal' || saved === 'mayor') return saved;
    }
    return activeAppMode;
  },

  setAppMode(mode: AppMode): void {
    activeAppMode = mode;
    if (typeof window !== 'undefined') {
      localStorage.setItem('cambiosjk_app_mode', mode);
    }
  },

  // Dynamic Keys
  getAccountsKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_accounts_v2';
  },
  getClientsKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_clients_v2';
  },
  getSuppliersKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_suppliers_v2';
  },
  getTransfersKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_transfers_v2';
  },
  getExpensesKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_expenses_v2';
  },
  getClosuresKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_closures_v2';
  },
  getSupplierPurchasesKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_sup_purchases_v2';
  },
  getSupplierPaymentsKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_sup_payments_v2';
  },
  getTransactionsDetalKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_txs_detal_v2';
  },
  getTransactionsMayorKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_txs_mayor_v2';
  },
  getDebtorsKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_debtors_v2';
  },
  getDebtPaymentsKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_debt_payments_v2';
  },
  getEmployeesKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_employees_v1';
  },
  getPayrollPaymentsKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_payroll_payments_v1';
  },
  getServiceExpensesKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_service_expenses_v1';
  },
  getAdjustmentsKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_ajustes_saldo_v1';
  },
  getRemesasKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_remesas_v1';
  },
  getRemitentesKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_remitentes_v1';
  },
  getPrestamosKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_prestamos_v1';
  },

  getGastosFijosKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_gastos_fijos_v1';
  },
  getRemesaPrefsKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_remesas_pref_pais_v1';
  },

  // ── Candado de días cerrados ──
  // Un día queda bloqueado cuando tiene cierre o cuando hay un cierre en una fecha posterior.
  getLockedThrough(mode?: AppMode): string | null {
    const m = mode || this.getAppMode();
    const dates = this.getClosures(m)
      .map((c) => c.date)
      .filter(Boolean)
      .sort();
    return dates.length > 0 ? dates[dates.length - 1] : null;
  },

  isDayLocked(date: string | undefined, mode?: AppMode): boolean {
    if (!date) return false;
    const lockedThrough = this.getLockedThrough(mode);
    return lockedThrough !== null && date.slice(0, 10) <= lockedThrough;
  },

  // Lanza un error (y avisa en pantalla) si se intenta mover dinero en un día cerrado
  assertDayOpen(date: string | undefined, mode: AppMode, what: string): void {
    if (!this.isDayLocked(date, mode)) return;
    const lockedThrough = this.getLockedThrough(mode);
    const msg =
      `El día ${date} ya está cerrado (hay cierre hasta el ${lockedThrough}).\n\n` +
      `No se puede ${what} en un día cerrado. Regístralo con fecha de hoy, ` +
      `o pide a un ADMIN que reabra el día desde "Cierre".`;
    AuditService.log({
      mode,
      action: 'bloqueado',
      entity: 'dia_cerrado',
      entityId: date || '',
      summary: `Intento de ${what} con fecha ${date} (día cerrado)`,
    });
    if (typeof window !== 'undefined') window.alert(msg);
    const err = new Error(msg);
    err.name = 'DiaCerradoError';
    throw err;
  },

  // Migración automática de datos antiguos para separar César a Detal y María a Mayor
  migrateOldDataIfNeeded(): void {
    if (typeof window === 'undefined') return;

    // Purga forzada y definitiva de deudores y transacciones huérfanas de Mayor tras reinicio
    const PURGE_MAYOR_GHOSTS = 'cambiosjk_purge_mayor_ghosts_v3';
    if (!localStorage.getItem(PURGE_MAYOR_GHOSTS)) {
      saveToStorage(this.getTransactionsMayorKey('mayor'), []);
      saveToStorage(this.getDebtorsKey('mayor'), []);
      saveToStorage(this.getDebtPaymentsKey('mayor'), []);
      localStorage.setItem(PURGE_MAYOR_GHOSTS, '1');
      console.log('[JK] Purga automática de deudores y ventas fantasmas de Mayor ejecutada.');
    }

    // Purga forzada v2 para eliminar a Glendys y deudores huérfanos sin ventas
    const PURGE_GLENDYS_V2 = 'cambiosjk_purge_glendys_v2';
    if (!localStorage.getItem(PURGE_GLENDYS_V2)) {
      const detalTxs = getFromStorage<TransactionDetal[]>(this.getTransactionsDetalKey('detal'), []);
      const activeClients = new Set(detalTxs.map((t) => (t.client_name || '').trim().toUpperCase()));
      const curDebtors = getFromStorage<Debtor[]>(this.getDebtorsKey('detal'), []);
      const cleaned = curDebtors.filter((d) => {
        if (!d) return false;
        const name = (d.client_name || '').trim().toUpperCase();
        if (name.includes('GLENDYS') || name.includes('GLENDY')) {
          recordDebtorDeletion('detal', d.id, name);
          queueDebtorRemote({ op: 'delete', mode: 'detal', id: d.id, name });
          return false;
        }
        return true;
      });
      saveToStorage(this.getDebtorsKey('detal'), cleaned);
      localStorage.setItem(PURGE_GLENDYS_V2, '1');
    }

    // Purga forzada y definitiva de deudores automáticos huérfanos de Detal (ej. GLENDYS sin transacciones)
    const PURGE_DETAL_GHOSTS = 'cambiosjk_purge_detal_ghosts_v1';
    if (!localStorage.getItem(PURGE_DETAL_GHOSTS)) {
      const detalTxs = getFromStorage<TransactionDetal[]>(this.getTransactionsDetalKey('detal'), []);
      const activeClients = new Set(detalTxs.map((t) => (t.client_name || '').trim().toUpperCase()));
      const curDebtors = getFromStorage<Debtor[]>(this.getDebtorsKey('detal'), []);
      const cleaned = curDebtors.filter((d) => {
        if (!d) return false;
        const isAuto = getManualDebt(d.notes) === 0 && Boolean(d.id?.startsWith('deb-auto-') || (d.notes && d.notes.toLowerCase().includes('sincronizado de operaciones')));
        if (isAuto && !activeClients.has((d.client_name || '').trim().toUpperCase())) {
          recordDebtorDeletion('detal', d.id);
          queueDebtorRemote({ op: 'delete', mode: 'detal', id: d.id });
          return false;
        }
        return true;
      });
      saveToStorage(this.getDebtorsKey('detal'), cleaned);
      localStorage.setItem(PURGE_DETAL_GHOSTS, '1');
      console.log('[JK] Purga automática de deudores fantasmas de Detal ejecutada.');
    }

    // Poda de auditoría local acumulada en navegadores para liberar espacio y acelerar la app
    const TRIM_AUDIT_KEY = 'cambiosjk_trim_audit_v1';
    if (!localStorage.getItem(TRIM_AUDIT_KEY)) {
      (['detal', 'mayor'] as AppMode[]).forEach((mode) => {
        try {
          const k = 'cambiosjk_' + mode + '_auditoria_v1';
          const raw = localStorage.getItem(k);
          if (raw) {
            const arr = JSON.parse(raw);
            if (Array.isArray(arr) && arr.length > 100) {
              localStorage.setItem(k, JSON.stringify(arr.slice(0, 100)));
            }
          }
        } catch {}
      });
      localStorage.setItem(TRIM_AUDIT_KEY, '1');
    }

    const MIGRATED_FLAG = 'cambiosjk_data_split_v2_migrated';
    if (localStorage.getItem(MIGRATED_FLAG)) return;

    try {
      // 1. Migrar Transacciones Detal (César va a detal)
      const oldDetalRaw = localStorage.getItem('cambiosjk_detal_v1');
      if (oldDetalRaw) {
        const oldDetal = JSON.parse(oldDetalRaw) as TransactionDetal[];
        if (Array.isArray(oldDetal)) {
          const detalList: TransactionDetal[] = [];
          const mayorList: TransactionDetal[] = [];
          oldDetal.forEach((tx) => {
            const clientName = (tx.client_name || '').toUpperCase();
            if (clientName.includes('MARIA')) {
              mayorList.push(tx);
            } else {
              detalList.push(tx);
            }
          });
          saveToStorage(this.getTransactionsDetalKey('detal'), detalList);
          if (mayorList.length > 0) {
            saveToStorage(this.getTransactionsDetalKey('mayor'), mayorList);
          }
        }
      }

      // 2. Migrar Transacciones Mayor (María va a mayor)
      const oldMayorRaw = localStorage.getItem('cambiosjk_mayor_v1');
      if (oldMayorRaw) {
        const oldMayor = JSON.parse(oldMayorRaw) as TransactionMayor[];
        if (Array.isArray(oldMayor)) {
          const detalList: TransactionMayor[] = [];
          const mayorList: TransactionMayor[] = [];
          oldMayor.forEach((tx) => {
            const clientName = (tx.client_name || '').toUpperCase();
            if (clientName.includes('CESAR')) {
              detalList.push(tx);
            } else {
              mayorList.push(tx);
            }
          });
          if (detalList.length > 0) {
            saveToStorage(this.getTransactionsMayorKey('detal'), detalList);
          }
          saveToStorage(this.getTransactionsMayorKey('mayor'), mayorList);
        }
      }

      // 3. Migrar Deudores
      const oldDebtorsRaw = localStorage.getItem('cambiosjk_debtors_v1');
      if (oldDebtorsRaw) {
        const oldDebtors = JSON.parse(oldDebtorsRaw) as Debtor[];
        if (Array.isArray(oldDebtors)) {
          const detalDebtors = oldDebtors.filter((d) => !d.client_name.toUpperCase().includes('MARIA'));
          const mayorDebtors = oldDebtors.filter((d) => !d.client_name.toUpperCase().includes('CESAR'));
          saveToStorage(this.getDebtorsKey('detal'), detalDebtors);
          saveToStorage(this.getDebtorsKey('mayor'), mayorDebtors);
        }
      }

      // 4. Migrar Abonos
      const oldPaymentsRaw = localStorage.getItem('cambiosjk_debt_payments_v1');
      if (oldPaymentsRaw) {
        const oldPayments = JSON.parse(oldPaymentsRaw) as DebtPayment[];
        if (Array.isArray(oldPayments)) {
          const detalPayments = oldPayments.filter((p) => !p.client_name.toUpperCase().includes('MARIA'));
          const mayorPayments = oldPayments.filter((p) => !p.client_name.toUpperCase().includes('CESAR'));
          saveToStorage(this.getDebtPaymentsKey('detal'), detalPayments);
          saveToStorage(this.getDebtPaymentsKey('mayor'), mayorPayments);
        }
      }

      localStorage.setItem(MIGRATED_FLAG, 'true');
      console.log('[JK] Migración y separación de datos Detal / Mayor completada.');
    } catch (err) {
      console.error('[JK] Error durante migración de datos:', err);
    }
  },

  // Sincronización con Supabase en segundo plano.
  // Si ya hay una descarga en curso para ese modo, no se lanza otra en paralelo:
  // se deja UNA sola pendiente para cuando termine (antes se acumulaban varias
  // descargas completas a la vez y se agotaba el presupuesto de disco de Supabase).
  syncFromSupabase(mode?: AppMode): Promise<void> {
    const m = mode || this.getAppMode();
    const running = syncEnCurso[m];
    if (running) {
      if (!syncEnCola[m]) {
        syncEnCola[m] = running
          .catch(() => {})
          .then(() => {
            syncEnCola[m] = undefined;
            return this.syncFromSupabase(m);
          });
      }
      return syncEnCola[m]!;
    }
    const p = this.syncFromSupabaseAhora(m).finally(() => {
      syncEnCurso[m] = undefined;
    });
    syncEnCurso[m] = p;
    return p;
  },

  // only: si viene, se descargan solo esas tablas (nombres de SYNC_PARTS). Las demás quedan en null y
  // su paso de unión se salta, así que cada tabla pasa por la MISMA unión protegida que la completa.
  async syncFromSupabaseAhora(m: AppMode, only?: Set<SyncPart>): Promise<void> {
    const pick = <T>(part: SyncPart, f: () => Promise<T | null>): Promise<T | null> =>
      !only || only.has(part) ? f() : Promise.resolve(null);
    try {
      // Enviar primero lo pendiente para no descargar filas que ya se borraron aquí
      if (!only || only.has('Debtors') || only.has('DebtPayments')) await flushDebtorOutbox().catch(() => {});
      const [remoteAdjustments, remoteAudit, remoteRemesas, remoteRemitentes, remoteGastosFijos, remotePrestamos] = await Promise.all([
        pick('Adjustments', () => SupabaseSyncService.fetchAdjustments(m)),
        pick('AuditEntries', () => SupabaseSyncService.fetchAuditEntries(m)),
        pick('Remesas', () => SupabaseSyncService.fetchRemesas(m)),
        pick('Remitentes', () => SupabaseSyncService.fetchRemitentes(m)),
        pick('GastosFijos', () => SupabaseSyncService.fetchGastosFijos(m)),
        pick('Prestamos', () => SupabaseSyncService.fetchPrestamos(m)),
      ]);
      if (remotePrestamos !== null) {
        const { merged, subir } = unirPrestamos(this.getAllPrestamos(m), remotePrestamos);
        subir.forEach((p) => {
          SupabaseSyncService.upsertPrestamo(p, m).catch(() => {});
        });
        saveToStorage(this.getPrestamosKey(m), merged);
      }
      if (remoteGastosFijos !== null) {
        const { merged, subir } = unirGastosFijos(this.getAllGastosFijos(m), remoteGastosFijos);
        subir.forEach((f) => {
          SupabaseSyncService.upsertGastoFijo(f, m).catch(() => {});
        });
        saveToStorage(this.getGastosFijosKey(m), merged);
      }
      if (remoteRemesas !== null) {
        // Gana la copia que avanzó más en su historial de estados
        const local = this.getRemesas(m);
        const byId = new Map<string, Remesa>();
        remoteRemesas.forEach((r) => byId.set(r.id, r));
        local.forEach((l) => {
          const r = byId.get(l.id);
          if (!r || (l.historial?.length || 0) > (r.historial?.length || 0)) {
            byId.set(l.id, l);
            SupabaseSyncService.upsertRemesa(l, m).catch(() => {});
          }
        });
        saveToStorage(
          this.getRemesasKey(m),
          Array.from(byId.values()).sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))
        );
      }
      if (remoteRemitentes !== null) {
        const local = this.getRemitentes(m);
        const byId = new Map<string, Remitente>();
        remoteRemitentes.forEach((r) => byId.set(r.id, r));
        local.forEach((l) => {
          const r = byId.get(l.id);
          // Gana la copia editada más recientemente (borrar un beneficiario también cuenta)
          const localNewer =
            l.updated_at || r?.updated_at
              ? (l.updated_at || '') > (r?.updated_at || '')
              : (l.beneficiarios?.length || 0) > (r?.beneficiarios?.length || 0);
          if (!r || localNewer) {
            byId.set(l.id, l);
            SupabaseSyncService.upsertRemitente(l, m).catch(() => {});
          }
        });
        saveToStorage(this.getRemitentesKey(m), Array.from(byId.values()));
      }
      if (remoteAdjustments !== null) {
        const local = this.getAdjustments(m);
        const remoteIds = new Set(remoteAdjustments.map((a) => a.id));
        const localPending = local.filter((a) => a && !remoteIds.has(a.id));
        localPending.forEach((a) => {
          SupabaseSyncService.upsertAdjustment(a, m).catch(() => {});
        });
        saveToStorage(this.getAdjustmentsKey(m), [...remoteAdjustments, ...localPending]);
      }
      if (remoteAudit !== null) {
        AuditService.mergeRemote(m, remoteAudit);
      }
      const fetchStartedAt = Date.now();
      const [
        remoteAccs,
        remoteClients,
        remoteSuppliers,
        remoteTransfers,
        remoteExpenses,
        remoteClosures,
        remoteTxsDetal,
        remoteTxsMayor,
        remoteDebtors,
        remoteDebtPayments,
        remotePurchases,
        remoteSupplierPayments,
        remoteEmployees,
        remotePayrollPayments,
        remoteServiceExpenses,
      ] = await Promise.all([
        pick('Accounts', () => SupabaseSyncService.fetchAccounts(m)),
        pick('Clients', () => SupabaseSyncService.fetchClients(m)),
        pick('Suppliers', () => SupabaseSyncService.fetchSuppliers(m)),
        pick('Transfers', () => SupabaseSyncService.fetchTransfers(m)),
        pick('Expenses', () => SupabaseSyncService.fetchExpenses(m)),
        pick('Closures', () => SupabaseSyncService.fetchClosures(m)),
        pick('TransactionsDetal', () => SupabaseSyncService.fetchTransactionsDetal(m)),
        pick('TransactionsMayor', () => SupabaseSyncService.fetchTransactionsMayor(m)),
        pick('Debtors', () => SupabaseSyncService.fetchDebtors(m)),
        pick('DebtPayments', () => SupabaseSyncService.fetchDebtPayments(m)),
        pick('SupplierPurchases', () => SupabaseSyncService.fetchSupplierPurchases(m)),
        pick('SupplierPayments', () => SupabaseSyncService.fetchSupplierPayments(m)),
        pick('Employees', () => SupabaseSyncService.fetchEmployees(m)),
        pick('PayrollPayments', () => SupabaseSyncService.fetchPayrollPayments(m)),
        pick('ServiceExpenses', () => SupabaseSyncService.fetchServiceExpenses(m)),
      ]);

      if (remoteAccs !== null) {
        const validRemote = remoteAccs.filter((a) => {
          if (isDeleted(a.id)) {
            SupabaseSyncService.deleteAccount(a.id, m).catch(() => {});
            return false;
          }
          return true;
        });

        const local = this.getAccounts(m);
        const remoteIds = new Set(validRemote.map((a) => a.id));
        const remoteNames = new Set(validRemote.map((a) => a.name.trim().toUpperCase()));

        // Preservar cuentas creadas localmente que aún no hayan llegado a Supabase y no hayan sido borradas
        const localPending = local.filter(
          (a) =>
            a &&
            !remoteIds.has(a.id) &&
            !remoteNames.has((a.name || '').trim().toUpperCase()) &&
            !isDeleted(a.id)
        );
        localPending.forEach((a) => {
          pushAccount(a, m).catch(() => {});
        });

        const localMap = new Map<string, Account>();
        local.forEach((a) => {
          if (a && a.id && !isDeleted(a.id)) localMap.set(a.id, a);
          if (a && a.name && !isDeleted(a.id)) localMap.set(a.name.trim().toUpperCase(), a);
        });

        const mergedAccounts = [
          ...validRemote.map((remote) => {
            const loc = localMap.get(remote.id) || localMap.get(remote.name.trim().toUpperCase());
            const mismo = !!loc && loc.id === remote.id;
            // Un cambio completo de la ficha (edición) que aún no sube: se mantiene y se reenvía
            if (mismo && isAccountPending(m, remote.id)) {
              pushAccount(loc!, m).catch(() => {});
              return loc!;
            }
            const pendiente = mismo ? pendingDeltaOf(m, remote.id) : 0;
            if (Math.abs(pendiente) >= 0.00005) pushBalanceDelta(remote.id, m).catch(() => {});
            // La descarga empezó antes del último movimiento de aquí: trae un saldo viejo, no lo pisa
            if (mismo && changedLocallySince(m, remote.id, fetchStartedAt)) return loc!;
            return {
              ...remote,
              current_balance: Number(((Number(remote.current_balance) || 0) + pendiente).toFixed(4)),
              account_subtype: remote.account_subtype || loc?.account_subtype || '',
              account_number: remote.account_number || loc?.account_number || '',
              notes: remote.notes || loc?.notes || '',
              scope: remote.scope || loc?.scope || m,
              order_index: remote.order_index !== undefined ? remote.order_index : loc?.order_index,
            };
          }),
          ...localPending,
        ];

        saveToStorage(this.getAccountsKey(m), mergedAccounts);
      }
      if (remoteClients !== null) {
        // Marcas de borrado: las de Supabase más las recién hechas aquí que aún no llegan
        const remoteTombs = remoteClients.filter((c) => isClientTomb(c) && !isDeleted(c.id));
        const remoteTombIds = new Set(remoteTombs.map((c) => c.id));
        const localTombs = this.getClientTombs(m).filter((c) => !remoteTombIds.has(c.id) && isRecentLocal(c));
        localTombs.forEach((c) => SupabaseSyncService.upsertClient(c, m).catch(() => {}));
        const tombs = [...remoteTombs, ...localTombs];
        const tombNames = new Set(tombs.map((c) => normClientName(c.name)));

        const validRemote = remoteClients.filter((c) => {
          if (!c || isClientTomb(c)) return false;
          if (isDeleted(c.id) || tombNames.has(normClientName(c.name))) {
            SupabaseSyncService.deleteClient(c.id, m).catch(() => {});
            return false;
          }
          return true;
        }).map((c) => {
          // Limpieza: teléfonos que solo repiten el nombre del cliente se borran también en Supabase
          if (!c || !isPhoneJustName(c.phone, c.name)) return c;
          const cleaned = { ...c, phone: '' };
          SupabaseSyncService.upsertClient(cleaned, m).catch(() => {});
          return cleaned;
        });

        const uniqueMap = new Map<string, Client>();
        validRemote.forEach((c) => {
          if (!c || !c.name) return;
          const key = c.name.trim().toUpperCase();
          if (!uniqueMap.has(key)) {
            uniqueMap.set(key, c);
          } else {
            const existing = uniqueMap.get(key)!;
            // Preservar teléfono, cédula o deuda si la otra copia los tiene
            const updated: Client = {
              ...existing,
              phone: existing.phone || c.phone || '',
              identification: existing.identification || c.identification || '',
              current_debt: existing.current_debt || c.current_debt || 0,
            };
            uniqueMap.set(key, updated);
          }
        });

        const sorted = [
          ...Array.from(uniqueMap.values()).sort((a, b) =>
            a.name.localeCompare(b.name, 'es', { sensitivity: 'base' })
          ),
          ...tombs,
        ];
        saveToStorage(this.getClientsKey(m), sorted);
      }
      if (remoteSuppliers !== null) {
        // Marcas de "proveedor recuperado": nunca se muestran. Si este equipo lo tenía como borrado
        // (fue el que lo borró), la marca le dice que ya se recuperó y no lo vuelve a borrar.
        const restoredIds = new Set(
          remoteSuppliers
            .filter((s) => s && typeof s.id === 'string' && s.id.startsWith(SUPPLIER_RESTORED_PREFIX))
            .map((s) => s.id.slice(SUPPLIER_RESTORED_PREFIX.length))
        );
        restoredIds.forEach((id) => {
          if (isDeleted(id)) unmarkDeleted(id);
        });
        const validRemote = remoteSuppliers.filter((s) => {
          if (!s || (typeof s.id === 'string' && s.id.startsWith(SUPPLIER_RESTORED_PREFIX))) return false;
          if (isDeleted(s.id)) {
            SupabaseSyncService.deleteSupplier(s.id, m).catch(() => {});
            return false;
          }
          return true;
        });
        const local = this.getSuppliers(m);
        const localById = new Map(local.filter(Boolean).map((s) => [s.id, s]));
        const mergedRemote = validRemote.map((remote) => {
          const loc = localById.get(remote.id);
          if (loc && supplierKeptLocally(m, remote.id, fetchStartedAt)) {
            pushSupplier(loc, m).catch(() => {});
            return loc;
          }
          return remote;
        });
        const remoteIds = new Set(validRemote.map((s) => s.id));
        const seenRemote = remoteIds.size < 1000 ? getSeenRemote(this.getSuppliersKey(m)) : new Set<string>();
        const pendingSup = getPendingSuppliers();
        const localPending = local.filter(
          (s) =>
            s &&
            !remoteIds.has(s.id) &&
            !isDeleted(s.id) &&
            // Un proveedor guardado aquí que Supabase aún no confirmó (p. ej. recién recuperado) se conserva
            (pendingSup[m + ':' + s.id] !== undefined ||
              (!seenRemote.has(s.id) && (seenRemote.size > 0 || isRecentLocal(s))))
        );
        rememberSeenRemote(this.getSuppliersKey(m), seenRemote, remoteIds);
        localPending.forEach((s) => {
          pushSupplier(s, m).catch(() => {});
        });
        saveToStorage(this.getSuppliersKey(m), [...mergedRemote, ...localPending]);
      }
      if (remoteTransfers !== null) {
        const validRemote = remoteTransfers.filter((t) => {
          if (isDeleted(t.id)) {
            SupabaseSyncService.deleteTransfer(t.id, m).catch(() => {});
            return false;
          }
          return true;
        });
        const local = this.getTransfers(m);
        const remoteIds = new Set(validRemote.map((t) => t.id));
        const seenRemote = remoteIds.size < 1000 ? getSeenRemote(this.getTransfersKey(m)) : new Set<string>();
        const localPending = local.filter((t) => t && !remoteIds.has(t.id) && !isDeleted(t.id) && !seenRemote.has(t.id) && (seenRemote.size > 0 || isRecentLocal(t)));
        rememberSeenRemote(this.getTransfersKey(m), seenRemote, remoteIds);
        localPending.forEach((t) => {
          SupabaseSyncService.upsertTransfer(t, m).catch(() => {});
        });
        saveToStorage(this.getTransfersKey(m), [...validRemote, ...localPending]);
      }
      if (remoteExpenses !== null) {
        const validRemote = remoteExpenses.filter((e) => {
          if (isDeleted(e.id)) {
            SupabaseSyncService.deleteExpense(e.id, m).catch(() => {});
            return false;
          }
          return true;
        });
        const local = this.getExpenses(m);
        const localById = new Map(local.filter(Boolean).map((e) => [e.id, e]));
        // Filas viejas en Supabase no traen moneda ni equivalente USD: se completan con la copia local,
        // o con la moneda de la cuenta; y se vuelven a subir para que queden guardadas.
        const accs = this.getAccounts(m);
        const mergedRemote = validRemote.map((e) => {
          if (e.currency && Number.isFinite(e.amount_usd)) return e;
          const loc = localById.get(e.id);
          const acc = accs.find((a) => a.id === e.account_id);
          const currency = (loc?.currency || e.currency || acc?.currency || 'USD') as Currency;
          const isUsd = currency === 'USD' || currency === 'USDT';
          const amountUsd = Number.isFinite(e.amount_usd)
            ? e.amount_usd
            : loc && Number.isFinite(loc.amount_usd)
            ? loc.amount_usd
            : isUsd
            ? Number(e.amount) || 0
            : 0;
          const fixed = { ...e, currency, amount_usd: amountUsd };
          if (loc && loc.currency) SupabaseSyncService.upsertExpense(fixed, m).catch(() => {});
          return fixed;
        });
        const remoteIds = new Set(validRemote.map((e) => e.id));
        const seenRemote = remoteIds.size < 1000 ? getSeenRemote(this.getExpensesKey(m)) : new Set<string>();
        const localPending = local.filter((e) => e && !remoteIds.has(e.id) && !isDeleted(e.id) && !seenRemote.has(e.id) && (seenRemote.size > 0 || isRecentLocal(e)));
        rememberSeenRemote(this.getExpensesKey(m), seenRemote, remoteIds);
        localPending.forEach((e) => {
          SupabaseSyncService.upsertExpense(e, m).catch(() => {});
        });
        saveToStorage(this.getExpensesKey(m), [...mergedRemote, ...localPending]);
      }
      if (remoteClosures !== null) {
        const validRemote = remoteClosures.filter((c) => {
          if (isDeleted(c.id)) {
            SupabaseSyncService.deleteClosure(c.id, m).catch(() => {});
            return false;
          }
          return true;
        });
        const local = this.getClosures(m);
        const remoteIds = new Set(validRemote.map((c) => c.id));
        const seenRemote = remoteIds.size < 1000 ? getSeenRemote(this.getClosuresKey(m)) : new Set<string>();
        const localPending = local.filter((c) => c && !remoteIds.has(c.id) && !isDeleted(c.id) && !seenRemote.has(c.id) && (seenRemote.size > 0 || isRecentLocal(c)));
        rememberSeenRemote(this.getClosuresKey(m), seenRemote, remoteIds);
        localPending.forEach((c) => {
          SupabaseSyncService.upsertClosure(c, m).catch(() => {});
        });
        // Cierres que llegaron sin desglose: se completa con la copia local, o en 0
        const localById = new Map(local.filter(Boolean).map((c) => [c.id, c]));
        const completed = validRemote.map((c) => {
          const loc = localById.get(c.id);
          return {
            ...c,
            profit_detal: c.profit_detal ?? loc?.profit_detal ?? 0,
            profit_mayor: c.profit_mayor ?? loc?.profit_mayor ?? 0,
            extra_income: c.extra_income ?? loc?.extra_income ?? 0,
            total_expenses: c.total_expenses ?? loc?.total_expenses ?? 0,
            profit_remesas: c.profit_remesas ?? loc?.profit_remesas ?? 0,
          };
        });
        saveToStorage(this.getClosuresKey(m), [...completed, ...localPending]);
      }
      if (remoteTxsDetal !== null) {
        const validRemote = remoteTxsDetal.filter((t) => {
          if (isDeleted(t.id)) {
            SupabaseSyncService.deleteTransactionDetal(t.id, m).catch(() => {});
            return false;
          }
          return true;
        });
        const local = getFromStorage<TransactionDetal[]>(this.getTransactionsDetalKey(m), []);
        const remoteIds = new Set(validRemote.map((t) => t.id));
        const seenRemote = remoteIds.size < 1000 ? getSeenRemote(this.getTransactionsDetalKey(m)) : new Set<string>();
        const localPending = local.filter((t) => !remoteIds.has(t.id) && !isDeleted(t.id) && !seenRemote.has(t.id) && (seenRemote.size > 0 || isRecentLocal(t)));
        rememberSeenRemote(this.getTransactionsDetalKey(m), seenRemote, remoteIds);
        localPending.forEach((tx) => {
          SupabaseSyncService.upsertTransactionDetal(tx, m).catch(() => {});
        });
        const merged = [...validRemote, ...localPending].sort((a, b) => {
          if (b.date !== a.date) return b.date.localeCompare(a.date);
          return (b.created_at || '').localeCompare(a.created_at || '');
        });
        saveToStorage(this.getTransactionsDetalKey(m), merged);
      }
      if (remoteTxsMayor !== null) {
        const validRemote = remoteTxsMayor.filter((t) => {
          if (isDeleted(t.id)) {
            SupabaseSyncService.deleteTransactionMayor(t.id, m).catch(() => {});
            return false;
          }
          return true;
        });
        const local = getFromStorage<TransactionMayor[]>(this.getTransactionsMayorKey(m), []);
        const remoteIds = new Set(validRemote.map((t) => t.id));
        const seenRemote = remoteIds.size < 1000 ? getSeenRemote(this.getTransactionsMayorKey(m)) : new Set<string>();
        const localPending = local.filter((t) => !remoteIds.has(t.id) && !isDeleted(t.id) && !seenRemote.has(t.id) && (seenRemote.size > 0 || isRecentLocal(t)));
        rememberSeenRemote(this.getTransactionsMayorKey(m), seenRemote, remoteIds);
        localPending.forEach((tx) => {
          SupabaseSyncService.upsertTransactionMayor(tx, m).catch(() => {});
        });
        const merged = [...validRemote, ...localPending].sort((a, b) => {
          if (b.date !== a.date) return b.date.localeCompare(a.date);
          return (b.created_at || '').localeCompare(a.created_at || '');
        });
        saveToStorage(this.getTransactionsMayorKey(m), merged);
      }
      if (remoteDebtors !== null) {
        const { debtors: mergedDebtors, staleRemoteIds } = mergeRemoteDebtors({
          remote: remoteDebtors,
          local: getFromStorage<Debtor[]>(this.getDebtorsKey(m), []) || [],
          tombstones: getDebtorTombstones(m),
          pendingIds: pendingUpsertIds(getDebtorOutbox(), m),
          fetchStartedAt,
        });
        saveToStorage(this.getDebtorsKey(m), mergedDebtors);
        // Filas que otro dispositivo (o un borrado fallido) dejó vivas en Supabase
        if (staleRemoteIds.length > 0) {
          staleRemoteIds.forEach((id) => queueDebtorRemote({ op: 'delete', mode: m, id }));
          flushDebtorOutbox().catch(() => {});
        }
      }
      if (remoteDebtPayments !== null) {
        const validRemote = remoteDebtPayments.filter((p) => !isDeleted(p.id));
        const remoteIds = new Set(validRemote.map((p) => p.id));
        const pendingIds = getPendingDebtPaymentIds(m);
        // Solo se conservan los abonos locales nunca confirmados; uno ya confirmado que falta
        // en Supabase fue borrado desde otro dispositivo y no debe resucitar.
        const localPending = (getFromStorage<DebtPayment[]>(this.getDebtPaymentsKey(m), []) || []).filter(
          (p) => p && pendingIds.has(p.id) && !remoteIds.has(p.id) && !isDeleted(p.id)
        );
        pendingIds.forEach((id) => {
          if (remoteIds.has(id) || isDeleted(id)) setDebtPaymentPending(id, m, false);
        });
        localPending.forEach((p) => pushDebtPayment(p, m));
        const merged = [...validRemote, ...localPending].sort((a, b) => {
          if (b.date !== a.date) return b.date.localeCompare(a.date);
          return (b.created_at || '').localeCompare(a.created_at || '');
        });
        saveToStorage(this.getDebtPaymentsKey(m), merged);
      }
      if (remotePurchases !== null) {
        const validRemote = remotePurchases.filter((p) => {
          if (isDeleted(p.id)) {
            SupabaseSyncService.deleteSupplierPurchase(p.id, m).catch(() => {});
            return false;
          }
          return true;
        });
        const local = this.getSupplierPurchases(m);
        const remoteIds = new Set(validRemote.map((p) => p.id));
        const seenRemote = remoteIds.size < 1000 ? getSeenRemote(this.getSupplierPurchasesKey(m)) : new Set<string>();
        const localPending = local.filter((p) => p && !remoteIds.has(p.id) && !isDeleted(p.id) && !seenRemote.has(p.id) && (seenRemote.size > 0 || isRecentLocal(p)));
        rememberSeenRemote(this.getSupplierPurchasesKey(m), seenRemote, remoteIds);
        localPending.forEach((p) => {
          SupabaseSyncService.upsertSupplierPurchase(p, m).catch(() => {});
        });
        saveToStorage(this.getSupplierPurchasesKey(m), [...validRemote, ...localPending]);
      }
      if (remoteSupplierPayments !== null) {
        const validRemote = remoteSupplierPayments.filter((p) => {
          if (isDeleted(p.id)) {
            SupabaseSyncService.deleteSupplierPayment(p.id, m).catch(() => {});
            return false;
          }
          return true;
        });
        const local = this.getSupplierPayments(m);
        const remoteIds = new Set(validRemote.map((p) => p.id));
        const seenRemote = remoteIds.size < 1000 ? getSeenRemote(this.getSupplierPaymentsKey(m)) : new Set<string>();
        const localPending = local.filter((p) => p && !remoteIds.has(p.id) && !isDeleted(p.id) && !seenRemote.has(p.id) && (seenRemote.size > 0 || isRecentLocal(p)));
        rememberSeenRemote(this.getSupplierPaymentsKey(m), seenRemote, remoteIds);
        localPending.forEach((p) => {
          SupabaseSyncService.upsertSupplierPayment(p, m).catch(() => {});
        });
        saveToStorage(this.getSupplierPaymentsKey(m), [...validRemote, ...localPending]);
      }
      if (remoteEmployees !== null) {
        const validRemote = remoteEmployees.filter((e) => {
          if (isDeleted(e.id)) {
            SupabaseSyncService.deleteEmployee(e.id, m).catch(() => {});
            return false;
          }
          return true;
        });
        const local = this.getEmployees(m);
        const remoteIds = new Set(validRemote.map((e) => e.id));
        const seenRemote = remoteIds.size < 1000 ? getSeenRemote(this.getEmployeesKey(m)) : new Set<string>();
        const localPending = local.filter((e) => e && !remoteIds.has(e.id) && !isDeleted(e.id) && !seenRemote.has(e.id) && (seenRemote.size > 0 || isRecentLocal(e)));
        rememberSeenRemote(this.getEmployeesKey(m), seenRemote, remoteIds);
        localPending.forEach((e) => {
          SupabaseSyncService.upsertEmployee(e, m).catch(() => {});
        });
        this.saveEmployees([...validRemote, ...localPending], m);
      }
      if (remotePayrollPayments !== null) {
        const validRemote = remotePayrollPayments.filter((p) => {
          if (isDeleted(p.id)) {
            SupabaseSyncService.deletePayrollPayment(p.id, m).catch(() => {});
            return false;
          }
          return true;
        });
        const local = this.getPayrollPayments(m);
        const remoteIds = new Set(validRemote.map((p) => p.id));
        const seenRemote = remoteIds.size < 1000 ? getSeenRemote(this.getPayrollPaymentsKey(m)) : new Set<string>();
        const localPending = local.filter((p) => p && !remoteIds.has(p.id) && !isDeleted(p.id) && !seenRemote.has(p.id) && (seenRemote.size > 0 || isRecentLocal(p)));
        rememberSeenRemote(this.getPayrollPaymentsKey(m), seenRemote, remoteIds);
        localPending.forEach((p) => {
          SupabaseSyncService.upsertPayrollPayment(p, m).catch(() => {});
        });
        const merged = [...validRemote, ...localPending].sort((a, b) => {
          if (b.date !== a.date) return b.date.localeCompare(a.date);
          return (b.created_at || '').localeCompare(a.created_at || '');
        });
        saveToStorage(this.getPayrollPaymentsKey(m), merged);
      }
      if (remoteServiceExpenses !== null) {
        const validRemote = remoteServiceExpenses.filter((s) => {
          if (isDeleted(s.id)) {
            SupabaseSyncService.deleteServiceExpense(s.id, m).catch(() => {});
            return false;
          }
          return true;
        });
        const local = this.getServiceExpenses(m);
        const remoteIds = new Set(validRemote.map((s) => s.id));
        const seenRemote = remoteIds.size < 1000 ? getSeenRemote(this.getServiceExpensesKey(m)) : new Set<string>();
        const localPending = local.filter((s) => s && !remoteIds.has(s.id) && !isDeleted(s.id) && !seenRemote.has(s.id) && (seenRemote.size > 0 || isRecentLocal(s)));
        rememberSeenRemote(this.getServiceExpensesKey(m), seenRemote, remoteIds);
        localPending.forEach((s) => {
          SupabaseSyncService.upsertServiceExpense(s, m).catch(() => {});
        });
        const merged = [...validRemote, ...localPending].sort((a, b) => {
          if (b.date !== a.date) return b.date.localeCompare(a.date);
          return (b.created_at || '').localeCompare(a.created_at || '');
        });
        saveToStorage(this.getServiceExpensesKey(m), merged);
      }
      // La deuda de cada proveedor sale de sus compras, remesas y pagos ya descargados
      if (remotePurchases !== null && remoteSupplierPayments !== null) {
        this.recalcAllSupplierDebts(m);
      }
    } catch (err) {
      console.warn('[Sync ' + m + '] Sincronización secundaria pospuesta:', err);
    }
  },

  // Sincronizar solo lo que avisó Supabase en tiempo real (para cuidar el disco), pero pasando por la
  // misma unión que la sincronización completa. Antes se reemplazaba la tabla local con la de Supabase
  // sin más: un saldo recién restado (pago a proveedor + comisión) volvía al valor viejo y se perdían
  // registros que aún no habían subido.
  async syncTableFromSupabase(tableNames?: string | string[], mode?: AppMode): Promise<void> {
    const m = mode || this.getAppMode();
    const names = (Array.isArray(tableNames) ? tableNames : tableNames ? [tableNames] : []).filter(Boolean);
    const parts = new Set<SyncPart>();
    for (const n of names) {
      const p = syncPartsForTable(n);
      if (!p) return this.syncFromSupabase(m);
      p.forEach((x) => parts.add(x));
    }
    if (parts.size === 0) return this.syncFromSupabase(m);
    // Si hay una sincronización completa en curso, esa ya trae todo
    if (syncEnCurso[m]) return syncEnCurso[m];
    return this.syncFromSupabaseAhora(m, parts);
  },


  // Accounts
  getAccounts(mode?: AppMode): Account[] {
    const m = mode || this.getAppMode();
    const key = this.getAccountsKey(m);
    if (typeof window !== 'undefined') {
      const item = localStorage.getItem(key);
      if (item !== null) {
        try {
          const parsed = JSON.parse(item);
          if (Array.isArray(parsed)) {
            return parsed.map((acc: any) => ({
              ...acc,
              current_balance: Number(acc.current_balance) || 0,
              is_active: acc.is_active !== undefined && acc.is_active !== null ? Boolean(acc.is_active) : true,
            }));
          }
        } catch {
          // ignore
        }
      }
    }
    const initial = m === 'mayor' ? INITIAL_ACCOUNTS_MAYOR : INITIAL_ACCOUNTS_DETAL;
    if (initial && initial.length > 0) {
      saveToStorage(key, initial);
      return initial;
    }
    saveToStorage(key, []);
    return [];
  },


  saveAccounts(accounts: Account[], mode?: AppMode): void {
    const m = mode || this.getAppMode();
    saveToStorage(this.getAccountsKey(m), accounts);
  },

  addAccount(account: Account, mode?: AppMode): Account {
    unmarkDeleted(account.id);
    const m = mode || this.getAppMode();
    const accounts = this.getAccounts(m);
    const existingIndex = accounts.findIndex(
      (a) =>
        a.id === account.id ||
        (a.name && account.name && a.name.trim().toUpperCase() === account.name.trim().toUpperCase())
    );
    let updated: Account[];
    if (existingIndex >= 0) {
      updated = [...accounts];
      updated[existingIndex] = { ...accounts[existingIndex], ...account };
    } else {
      updated = [...accounts, account];
    }
    this.saveAccounts(updated, m);
    AuditService.log({
      mode: m,
      action: existingIndex >= 0 ? 'editar' : 'crear',
      entity: 'cuenta',
      entityId: account.id,
      summary: `${existingIndex >= 0 ? 'Actualizada' : 'Creada'} cuenta ${account.name} (${account.currency}) con saldo ${account.current_balance}`,
      data: account,
    });
    pushAccount(account, m).catch((err) => {
      console.error(`[SupabaseSync] Error al subir cuenta ${account.name} a Supabase:`, err);
    });
    return account;
  },

  updateAccount(accountId: string, updates: Partial<Account>, mode?: AppMode): void {
    const m = mode || this.getAppMode();
    const accounts = this.getAccounts(m);
    let updatedAcc: Account | null = null;
    let previous: Account | null = null;
    const updated = accounts.map((acc) => {
      if (acc.id === accountId) {
        previous = acc;
        updatedAcc = { ...acc, ...updates };
        return updatedAcc;
      }
      return acc;
    });
    this.saveAccounts(updated, m);
    const prev = previous as Account | null;
    const next = updatedAcc as Account | null;
    if (prev && next) {
      const balanceChanged =
        Math.abs((Number(prev.current_balance) || 0) - (Number(next.current_balance) || 0)) > 0.00005 ||
        Math.abs((Number(prev.initial_balance) || 0) - (Number(next.initial_balance) || 0)) > 0.00005;
      // Solo se registran en bitácora los cambios de dinero o de datos clave (no el orden en pantalla)
      const keys = Object.keys(updates).filter((k) => k !== 'order_index');
      if (balanceChanged || keys.length > 0) {
        AuditService.log({
          mode: m,
          action: 'editar',
          entity: 'cuenta',
          entityId: accountId,
          summary: balanceChanged
            ? `Saldo de ${next.name} cambiado de ${prev.current_balance} a ${next.current_balance}` +
              (prev.initial_balance !== next.initial_balance
                ? ` (saldo inicial ${prev.initial_balance ?? 0} → ${next.initial_balance ?? 0})`
                : '')
            : `Datos de la cuenta ${next.name} actualizados`,
          data: { antes: prev, despues: next },
        });
      }
    }
    if (updatedAcc) {
      pushAccount(updatedAcc, m).catch(() => {});
    }
  },

  // Guarda lo editado en la ficha de la cuenta sin tomar el saldo actual escrito (ese va por ajuste).
  // Si cambió el saldo inicial, el saldo actual sube o baja la misma diferencia para seguir
  // siendo saldo inicial + operaciones.
  saveAccountEdit(updated: Account, mode?: AppMode): void {
    const m = mode || this.getAppMode();
    const before = this.getAccounts(m).find((a) => a.id === updated.id);
    if (!before) {
      this.updateAccount(updated.id, updated, m);
      return;
    }
    const deltaIni = (Number(updated.initial_balance) || 0) - (Number(before.initial_balance) || 0);
    this.updateAccount(
      updated.id,
      { ...updated, current_balance: Number(((Number(before.current_balance) || 0) + deltaIni).toFixed(4)) },
      m
    );
  },

  async deleteAccount(accountId: string, mode?: AppMode): Promise<void> {
    markAsDeleted(accountId);
    const m = mode || this.getAppMode();
    const accounts = this.getAccounts(m);
    const removed = accounts.find((acc) => acc.id === accountId);
    if (removed) {
      AuditService.log({
        mode: m,
        action: 'eliminar',
        entity: 'cuenta',
        entityId: accountId,
        summary: `Eliminada cuenta ${removed.name} con saldo ${removed.current_balance} ${removed.currency}`,
        data: removed,
      });
    }
    const updated = accounts.filter((acc) => acc.id !== accountId);
    this.saveAccounts(updated, m);
    await SupabaseSyncService.deleteAccount(accountId, m).catch(() => {});
  },

  updateAccountBalance(accountId: string, delta: number, mode?: AppMode): void {
    const m = mode || this.getAppMode();
    const accounts = this.getAccounts(m);
    let updatedAcc: Account | null = null;
    const updated = accounts.map((acc) => {
      if (acc.id === accountId) {
        updatedAcc = {
          ...acc,
          current_balance: Number((acc.current_balance + delta).toFixed(4)),
        };
        return updatedAcc;
      }
      return acc;
    });
    this.saveAccounts(updated, m);
    if (updatedAcc && Math.abs(delta) >= 0.00005) {
      addPendingDelta(m + ':' + accountId, delta);
      pushBalanceDelta(accountId, m).catch(() => {});
    }
  },

  // ── Ajustes de saldo con motivo ──
  getAdjustments(mode?: AppMode): BalanceAdjustment[] {
    const m = mode || this.getAppMode();
    return getFromStorage<BalanceAdjustment[]>(this.getAdjustmentsKey(m), []);
  },

  saveAdjustment(adj: BalanceAdjustment, mode: AppMode): BalanceAdjustment {
    const all = this.getAdjustments(mode);
    all.unshift(adj);
    saveToStorage(this.getAdjustmentsKey(mode), all);
    SupabaseSyncService.upsertAdjustment(adj, mode).catch(() => {});
    AuditService.log({
      mode,
      action: 'ajuste_saldo',
      entity: 'cuenta',
      entityId: adj.account_id,
      summary:
        adj.kind === 'manual'
          ? `Ajuste de saldo ${adj.account_name}: ${adj.previous_balance} → ${adj.new_balance} ${adj.currency}`
          : `Diferencia reconocida en ${adj.account_name}: ${adj.delta > 0 ? '+' : ''}${adj.delta} ${adj.currency}`,
      reason: adj.reason,
      data: adj,
    });
    return adj;
  },

  // Cambia el saldo de una cuenta dejando un ajuste con motivo (reemplaza la edición directa del número)
  adjustAccountBalance(accountId: string, newBalance: number, reason: string, mode?: AppMode): BalanceAdjustment | null {
    const m = mode || this.getAppMode();
    const acc = this.getAccounts(m).find((a) => a.id === accountId);
    if (!acc) return null;
    const delta = Number((newBalance - (acc.current_balance || 0)).toFixed(4));
    if (Math.abs(delta) < 0.00005) return null;
    const motivo = (reason || '').trim();
    if (!motivo) throw new Error('El ajuste de saldo necesita un motivo.');
    const today = localDateStr();
    this.assertDayOpen(today, m, 'ajustar un saldo');
    const adj: BalanceAdjustment = {
      id: 'adj-' + Date.now(),
      date: today,
      account_id: acc.id,
      account_name: acc.name,
      currency: acc.currency,
      previous_balance: Number((acc.current_balance || 0).toFixed(4)),
      new_balance: Number(newBalance.toFixed(4)),
      delta,
      reason: motivo,
      kind: 'manual',
      user_email: getActor()?.email,
      created_at: new Date().toISOString(),
    };
    this.saveAdjustment(adj, m);
    this.updateAccountBalance(acc.id, delta, m);
    return adj;
  },

  // Deja el saldo de cada cuenta igual al saldo según libro (saldo inicial + operaciones).
  // Sirve para recuperar saldos que se pisaron; cada cambio queda en la bitácora.
  restoreBalancesFromLedger(rows: { accountId: string; libro: number }[], mode?: AppMode): number {
    const m = mode || this.getAppMode();
    if (!isActorAdmin()) throw new Error('Solo un ADMIN puede restaurar saldos.');
    const accounts = this.getAccounts(m);
    let changed = 0;
    rows.forEach(({ accountId, libro }) => {
      const acc = accounts.find((a) => a.id === accountId);
      if (!acc || Math.abs((acc.current_balance || 0) - libro) < 0.005) return;
      this.updateAccount(acc.id, { current_balance: Number(libro.toFixed(4)) }, m);
      changed++;
    });
    return changed;
  },

  // Ingresos marcados como APERTURA (saldo con que arrancó la cuenta)
  getAperturaIncomes(mode?: AppMode): Expense[] {
    const m = mode || this.getAppMode();
    return this.getExpenses(m).filter(
      (e) => e && e.type === 'ingreso' && !!e.account_id && /^\s*APERTUR/i.test(e.description || '')
    );
  },

  // Pasa esos ingresos al saldo inicial de su cuenta y los borra. El saldo actual no cambia:
  // el monto ya estaba sumado por el ingreso y ahora queda como saldo inicial.
  convertAperturaIncomes(mode?: AppMode): number {
    const m = mode || this.getAppMode();
    if (!isActorAdmin()) throw new Error('Solo un ADMIN puede cambiar saldos iniciales.');
    const aperturas = this.getAperturaIncomes(m);
    if (aperturas.length === 0) return 0;
    const byAccount = new Map<string, number>();
    aperturas.forEach((e) => byAccount.set(e.account_id!, (byAccount.get(e.account_id!) || 0) + e.amount));
    byAccount.forEach((sum, accountId) => {
      const acc = this.getAccounts(m).find((a) => a.id === accountId);
      if (!acc) return;
      this.updateAccount(accountId, { initial_balance: Number(((acc.initial_balance || 0) + sum).toFixed(4)) }, m);
    });
    const ids = new Set(aperturas.filter((e) => byAccount.has(e.account_id!)).map((e) => e.id));
    ids.forEach((id) => {
      markAsDeleted(id);
      SupabaseSyncService.deleteExpense(id, m).catch(() => {});
    });
    saveToStorage(this.getExpensesKey(m), this.getExpenses(m).filter((e) => !ids.has(e.id)));
    AuditService.log({
      mode: m,
      action: 'editar',
      entity: 'cuenta',
      entityId: 'aperturas',
      summary: `${ids.size} ingresos de APERTURA pasados a saldo inicial de su cuenta`,
      data: aperturas,
    });
    return ids.size;
  },

  // Reconoce en el libro una diferencia que ya existe en el saldo (no cambia el saldo)
  recognizeDifference(accountId: string, difference: number, reason: string, mode?: AppMode): BalanceAdjustment | null {
    const m = mode || this.getAppMode();
    if (!isActorAdmin()) throw new Error('Solo un ADMIN puede reconocer diferencias de saldo.');
    const acc = this.getAccounts(m).find((a) => a.id === accountId);
    if (!acc || Math.abs(difference) < 0.00005) return null;
    const motivo = (reason || '').trim();
    if (!motivo) throw new Error('Hace falta un motivo.');
    const today = localDateStr();
    this.assertDayOpen(today, m, 'reconocer una diferencia de saldo');
    const adj: BalanceAdjustment = {
      id: 'adj-' + Date.now(),
      date: today,
      account_id: acc.id,
      account_name: acc.name,
      currency: acc.currency,
      previous_balance: Number(((acc.current_balance || 0) - difference).toFixed(4)),
      new_balance: Number((acc.current_balance || 0).toFixed(4)),
      delta: Number(difference.toFixed(4)),
      reason: motivo,
      kind: 'reconciliacion',
      user_email: getActor()?.email,
      created_at: new Date().toISOString(),
    };
    return this.saveAdjustment(adj, m);
  },

  // Datos de ambas unidades (detal y mayor) para armar el libro contable
  getLedgerSources(): LedgerSources {
    const modes: AppMode[] = ['detal', 'mayor'];
    const accounts: Account[] = [];
    const seen = new Set<string>();
    modes.forEach((mm) =>
      this.getAccounts(mm).forEach((a) => {
        if (a && a.id && !seen.has(a.id)) {
          seen.add(a.id);
          accounts.push({ ...a, scope: a.scope || mm });
        }
      })
    );
    const byMode = {} as LedgerSources['byMode'];
    modes.forEach((mm) => {
      byMode[mm] = {
        detalTxs: getFromStorage<TransactionDetal[]>(this.getTransactionsDetalKey(mm), []).filter(Boolean),
        mayorTxs: getFromStorage<TransactionMayor[]>(this.getTransactionsMayorKey(mm), []).filter(Boolean),
        transfers: this.getTransfers(mm).filter(Boolean),
        expenses: this.getExpenses(mm).filter(Boolean),
        purchases: this.getSupplierPurchases(mm).filter(Boolean),
        supplierPayments: this.getSupplierPayments(mm).filter(Boolean),
        debtPayments: this.getDebtPayments(mm).filter(Boolean),
        adjustments: this.getAdjustments(mm).filter(Boolean),
        remesas: this.getRemesas(mm).filter(Boolean),
        prestamos: this.getAllPrestamos(mm).filter(Boolean),
      };
    });
    return { accounts, byMode };
  },

  // ── Remesas ──
  getRemesas(mode?: AppMode): Remesa[] {
    const m = mode || this.getAppMode();
    return getFromStorage<Remesa[]>(this.getRemesasKey(m), []);
  },

  getRemitentes(mode?: AppMode): Remitente[] {
    const m = mode || this.getAppMode();
    return getFromStorage<Remitente[]>(this.getRemitentesKey(m), []);
  },

  // Crea o actualiza un remitente (y agrega el beneficiario si es nuevo)
  saveRemitente(
    data: { id?: string; name: string; identification?: string; phone?: string },
    beneficiario: Beneficiario | null,
    mode?: AppMode
  ): { remitente: Remitente; beneficiario: Beneficiario | null } {
    const m = mode || this.getAppMode();
    const all = this.getRemitentes(m);
    const name = data.name.trim().toUpperCase();
    let rem =
      all.find((r) => data.id && r.id === data.id) ||
      all.find((r) => r.name.trim().toUpperCase() === name) ||
      null;
    if (!rem) {
      rem = {
        id: 'rem-' + Date.now(),
        name,
        identification: data.identification?.trim() || '',
        phone: data.phone?.trim() || '',
        beneficiarios: [],
        created_at: new Date().toISOString(),
      };
      all.unshift(rem);
    } else {
      rem.identification = data.identification?.trim() || rem.identification;
      rem.phone = data.phone?.trim() || rem.phone;
    }
    let ben: Beneficiario | null = null;
    if (beneficiario) {
      const bname = beneficiario.name.trim().toUpperCase();
      ben =
        rem.beneficiarios.find((b) => b.id === beneficiario.id) ||
        rem.beneficiarios.find(
          (b) => b.name.trim().toUpperCase() === bname && b.country === beneficiario.country
        ) ||
        null;
      if (ben) {
        Object.assign(ben, { ...beneficiario, id: ben.id, name: bname });
      } else {
        ben = { ...beneficiario, id: 'ben-' + Date.now(), name: bname };
        rem.beneficiarios.push(ben);
      }
    }
    rem.updated_at = new Date().toISOString();
    saveToStorage(this.getRemitentesKey(m), all);
    SupabaseSyncService.upsertRemitente(rem, m).catch(() => {});
    return { remitente: rem, beneficiario: ben };
  },

  updateBeneficiario(remitenteId: string, ben: Beneficiario, mode?: AppMode): void {
    const m = mode || this.getAppMode();
    const all = this.getRemitentes(m);
    const rem = all.find((r) => r.id === remitenteId);
    const cur = rem?.beneficiarios.find((b) => b.id === ben.id);
    if (!rem || !cur) throw new Error('No se encontró el beneficiario.');
    if (!ben.name.trim()) throw new Error('El beneficiario necesita un nombre.');
    Object.assign(cur, { ...ben, id: cur.id, country: ben.country || cur.country, name: ben.name.trim().toUpperCase() });
    rem.updated_at = new Date().toISOString();
    saveToStorage(this.getRemitentesKey(m), all);
    SupabaseSyncService.upsertRemitente(rem, m).catch(() => {});
    AuditService.log({
      mode: m,
      action: 'editar',
      entity: 'beneficiario',
      entityId: cur.id,
      summary: `Beneficiario ${cur.name} de ${rem.name} actualizado`,
      data: { ...cur },
    });
  },

  // Al renombrar un cliente, sus beneficiarios lo siguen (el remitente se busca por nombre)
  renameRemitente(oldName: string, newName: string, mode?: AppMode): void {
    const m = mode || this.getAppMode();
    const from = oldName.trim().toUpperCase();
    const to = newName.trim().toUpperCase();
    if (!from || !to || from === to) return;
    const all = this.getRemitentes(m);
    const rem = all.find((r) => r.name.trim().toUpperCase() === from);
    if (!rem || all.some((r) => r.name.trim().toUpperCase() === to)) return;
    rem.name = to;
    rem.updated_at = new Date().toISOString();
    saveToStorage(this.getRemitentesKey(m), all);
    SupabaseSyncService.upsertRemitente(rem, m).catch(() => {});
  },

  deleteBeneficiario(remitenteId: string, beneficiarioId: string, mode?: AppMode): void {
    const m = mode || this.getAppMode();
    const all = this.getRemitentes(m);
    const rem = all.find((r) => r.id === remitenteId);
    const cur = rem?.beneficiarios.find((b) => b.id === beneficiarioId);
    if (!rem || !cur) return;
    rem.beneficiarios = rem.beneficiarios.filter((b) => b.id !== beneficiarioId);
    rem.updated_at = new Date().toISOString();
    saveToStorage(this.getRemitentesKey(m), all);
    SupabaseSyncService.upsertRemitente(rem, m).catch(() => {});
    AuditService.log({
      mode: m,
      action: 'eliminar',
      entity: 'beneficiario',
      entityId: cur.id,
      summary: `Beneficiario ${cur.name} de ${rem.name} eliminado (las remesas anteriores conservan sus datos)`,
      data: { ...cur },
    });
  },

  getRemesaPrefs(mode?: AppMode): Record<string, { metodo: RemesaMetodoPago; cuenta_pago_id?: string; aliado_id?: string }> {
    const m = mode || this.getAppMode();
    return getFromStorage(this.getRemesaPrefsKey(m), {});
  },

  saveRemesaPref(pais: string, pref: { metodo: RemesaMetodoPago; cuenta_pago_id?: string; aliado_id?: string }, mode?: AppMode): void {
    const m = mode || this.getAppMode();
    const prefs = this.getRemesaPrefs(m);
    prefs[pais] = pref;
    saveToStorage(this.getRemesaPrefsKey(m), prefs);
  },

  persistRemesa(remesa: Remesa, mode: AppMode): void {
    const all = this.getRemesas(mode);
    const idx = all.findIndex((r) => r.id === remesa.id);
    if (idx >= 0) all[idx] = remesa;
    else all.unshift(remesa);
    saveToStorage(this.getRemesasKey(mode), all);
    SupabaseSyncService.upsertRemesa(remesa, mode).catch(() => {});
  },

  // Registrar una remesa: el dinero del remitente entra a la cuenta de cobro
  createRemesa(
    input: Omit<Remesa, 'id' | 'numero' | 'created_at' | 'estado' | 'historial' | 'date'>,
    mode?: AppMode,
    fecha?: string
  ): Remesa {
    const m = mode || this.getAppMode();
    // Fecha de la remesa: la que se eligió en el formulario (p. ej. una fecha fija anterior) o la de hoy
    const today = fecha && /^\d{4}-\d{2}-\d{2}$/.test(fecha) ? fecha : localDateStr();
    this.assertDayOpen(today, m, 'registrar una remesa');
    if (!input.cuenta_cobro_id) throw new Error('Falta la cuenta donde se cobró.');
    if (!(input.total_cobrado > 0) || !(input.monto_pago > 0)) throw new Error('Los montos deben ser mayores que cero.');
    if ((input.monto_fiado || 0) < 0 || (input.monto_fiado || 0) > input.total_cobrado)
      throw new Error('El fiado no puede ser mayor que el total a cobrar.');
    const all = this.getRemesas(m);
    const numero = all.reduce((max, r) => Math.max(max, r.numero || 0), 0) + 1;
    const now = new Date().toISOString();
    const remesa: Remesa = {
      ...input,
      id: 'rms-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      numero,
      date: today,
      created_at: now,
      estado: 'cobrada',
      historial: [{ estado: 'cobrada', ts: now, date: today, user_email: getActor()?.email }],
    };
    this.persistRemesa(remesa, m);
    const caja = remesa.total_cobrado - (remesa.monto_fiado || 0);
    if (caja) this.updateAccountBalance(remesa.cuenta_cobro_id, caja, m);
    this.saveRemesaPref(
      remesa.pais_pago,
      { metodo: remesa.metodo_pago, cuenta_pago_id: remesa.cuenta_pago_id, aliado_id: remesa.aliado_id },
      m
    );
    AuditService.log({
      mode: m,
      action: 'crear',
      entity: 'remesa',
      entityId: remesa.id,
      summary: `Remesa #${remesa.numero} de ${remesa.remitente_name} a ${remesa.beneficiario.name} (${remesa.pais_pago}): cobrado ${remesa.total_cobrado} ${remesa.moneda_origen}${remesa.monto_fiado ? ` (fiado ${remesa.monto_fiado})` : ''}, a pagar ${remesa.monto_pago} ${remesa.moneda_pago}`,
      data: remesa,
    });
    // El fiado aparece en Deudores (se recalcula desde las remesas)
    if (remesa.fiado_usd) this.getDebtors(m);
    return remesa;
  },

  // Cambia el estado de una remesa y mueve los saldos que correspondan
  changeRemesaEstado(
    id: string,
    nuevo: RemesaEstado,
    opts: {
      nota?: string;
      referencia_pago?: string;
      metodo_pago?: RemesaMetodoPago;
      cuenta_pago_id?: string;
      aliado_id?: string;
      aliado_name?: string;
    } = {},
    mode?: AppMode
  ): Remesa {
    const m = mode || this.getAppMode();
    const remesa = this.getRemesas(m).find((r) => r.id === id);
    if (!remesa) throw new Error('No se encontró la remesa.');
    const allowed: Record<RemesaEstado, RemesaEstado[]> = {
      cobrada: ['en_proceso', 'pagada', 'anulada'],
      en_proceso: ['pagada', 'fallida', 'anulada'],
      fallida: ['en_proceso', 'anulada'],
      pagada: [],
      anulada: [],
    };
    if (!allowed[remesa.estado].includes(nuevo)) {
      throw new Error(`Una remesa ${remesa.estado.replace('_', ' ')} no puede pasar a ${nuevo.replace('_', ' ')}.`);
    }
    const today = localDateStr();
    const now = new Date().toISOString();
    const updated: Remesa = { ...remesa, historial: [...(remesa.historial || [])] };

    if (opts.metodo_pago) {
      updated.metodo_pago = opts.metodo_pago;
      updated.cuenta_pago_id = opts.metodo_pago === 'cuenta_propia' ? opts.cuenta_pago_id : undefined;
      updated.aliado_id = opts.metodo_pago === 'aliado' ? opts.aliado_id : undefined;
      updated.aliado_name = opts.metodo_pago === 'aliado' ? opts.aliado_name : undefined;
    }

    if (nuevo === 'pagada') {
      this.assertDayOpen(today, m, 'marcar una remesa como pagada');
      if (updated.metodo_pago === 'cuenta_propia') {
        if (!updated.cuenta_pago_id) throw new Error('Elige la cuenta desde donde se pagó.');
        this.updateAccountBalance(updated.cuenta_pago_id, -updated.monto_pago, m);
      } else {
        if (!updated.aliado_id) throw new Error('Elige el aliado que pagó.');
        this.updateSupplierDebt(updated.aliado_id, updated.costo_usd, m);
      }
      updated.fecha_pago = today;
      updated.referencia_pago = opts.referencia_pago || updated.referencia_pago;
    }

    if (nuevo === 'anulada') {
      if (!isActorAdmin()) throw new Error('Solo un ADMIN puede anular una remesa.');
      if (!(opts.nota || '').trim()) throw new Error('Para anular hace falta un motivo.');
      this.assertDayOpen(today, m, 'anular una remesa');
      // Se devuelve al remitente lo cobrado: sale de la cuenta de cobro
      const caja = updated.total_cobrado - (updated.monto_fiado || 0);
      if (caja) this.updateAccountBalance(updated.cuenta_cobro_id, -caja, m);
      updated.fecha_anulacion = today;
    }

    updated.estado = nuevo;
    updated.historial.push({ estado: nuevo, ts: now, date: today, user_email: getActor()?.email, nota: opts.nota });
    this.persistRemesa(updated, m);
    if (updated.aliado_id) this.recalcSupplierDebt(updated.aliado_id, m);
    if (opts.metodo_pago) {
      this.saveRemesaPref(
        updated.pais_pago,
        { metodo: updated.metodo_pago, cuenta_pago_id: updated.cuenta_pago_id, aliado_id: updated.aliado_id },
        m
      );
    }
    AuditService.log({
      mode: m,
      action: nuevo === 'anulada' ? 'eliminar' : 'editar',
      entity: 'remesa',
      entityId: id,
      summary: `Remesa #${updated.numero} (${updated.beneficiario.name}) pasó de ${remesa.estado.replace('_', ' ')} a ${nuevo.replace('_', ' ')}`,
      reason: opts.nota,
      data: { antes: remesa.estado, despues: nuevo, referencia_pago: updated.referencia_pago },
    });
    // Al anular, el fiado sale de Deudores
    if (nuevo === 'anulada' && updated.fiado_usd) this.getDebtors(m);
    return updated;
  },

  // Solo ADMIN: deshace el pago de una remesa pagada y la devuelve a "cobrada"
  revertirPagoRemesa(id: string, nota: string, mode?: AppMode): Remesa {
    const m = mode || this.getAppMode();
    const remesa = this.getRemesas(m).find((r) => r.id === id);
    if (!remesa) throw new Error('No se encontró la remesa.');
    if (remesa.estado !== 'pagada') throw new Error('Solo se puede revertir el pago de una remesa pagada.');
    if (!isActorAdmin()) throw new Error('Solo un ADMIN puede revertir el pago de una remesa.');
    const motivo = (nota || '').trim();
    if (!motivo) throw new Error('Para revertir el pago hace falta un motivo.');
    const today = localDateStr();
    this.assertDayOpen(today, m, 'revertir el pago de una remesa');
    const now = new Date().toISOString();

    // Se devuelve lo pagado: vuelve a la cuenta de pago, o se le baja la deuda al aliado
    if (remesa.metodo_pago === 'cuenta_propia') {
      if (remesa.cuenta_pago_id) this.updateAccountBalance(remesa.cuenta_pago_id, remesa.monto_pago, m);
    } else if (remesa.aliado_id) {
      this.updateSupplierDebt(remesa.aliado_id, -remesa.costo_usd, m);
    }

    const pago = [...(remesa.historial || [])].reverse().find((h) => h.estado === 'pagada');
    const updated: Remesa = {
      ...remesa,
      estado: 'cobrada',
      fecha_pago: undefined,
      pagos_revertidos: [
        ...(remesa.pagos_revertidos || []),
        {
          fecha_pago: remesa.fecha_pago || pago?.date || today,
          ts_pago: pago?.ts,
          fecha_reverso: today,
          ts: now,
          metodo_pago: remesa.metodo_pago,
          cuenta_pago_id: remesa.cuenta_pago_id,
          aliado_id: remesa.aliado_id,
          aliado_name: remesa.aliado_name,
          monto_pago: remesa.monto_pago,
          costo_usd: remesa.costo_usd,
          ganancia_usd: remesa.ganancia_usd,
          referencia_pago: remesa.referencia_pago,
          nota: motivo,
          user_email: getActor()?.email,
        },
      ],
      historial: [
        ...(remesa.historial || []),
        { estado: 'cobrada', ts: now, date: today, user_email: getActor()?.email, nota: 'Pago revertido: ' + motivo },
      ],
    };
    this.persistRemesa(updated, m);
    if (remesa.aliado_id) this.recalcSupplierDebt(remesa.aliado_id, m);
    AuditService.log({
      mode: m,
      action: 'editar',
      entity: 'remesa',
      entityId: id,
      summary: `Remesa #${updated.numero} (${updated.beneficiario.name}): pago revertido, vuelve a cobrada`,
      reason: motivo,
      data: { antes: 'pagada', despues: 'cobrada', metodo_pago: remesa.metodo_pago, monto_pago: remesa.monto_pago },
    });
    return updated;
  },

  // Corrige el remitente de una remesa. La deuda fiada se recalcula sola en Deudores porque
  // sale de remitente_name; el beneficiario se copia al remitente nuevo.
  renameRemesaRemitente(id: string, newName: string, mode?: AppMode): Remesa | null {
    const m = mode || this.getAppMode();
    const remesa = this.getRemesas(m).find((r) => r.id === id);
    const upperNew = newName.trim().toUpperCase();
    if (!remesa || !upperNew) return null;
    if (remesa.remitente_name.trim().toUpperCase() === upperNew) return remesa;
    const { remitente } = this.saveRemitente({ name: upperNew }, remesa.beneficiario, m);
    const updated: Remesa = {
      ...remesa,
      remitente_id: remitente.id,
      remitente_name: remitente.name,
      remitente_identification: remitente.identification,
      remitente_phone: remitente.phone,
    };
    this.persistRemesa(updated, m);
    if (remesa.fiado_usd) this.getDebtors(m);
    AuditService.log({
      mode: m,
      action: 'editar',
      entity: 'remesa',
      entityId: id,
      summary: `Remesa #${remesa.numero}: remitente cambiado de ${remesa.remitente_name} a ${remitente.name}`,
      data: updated,
    });
    return updated;
  },

  editRemesa(
    id: string,
    changes: { remitente_name?: string; cuenta_cobro_id?: string; cuenta_pago_id?: string },
    mode?: AppMode
  ): Remesa | null {
    const m = mode || this.getAppMode();
    let remesa = this.getRemesas(m).find((r) => r.id === id);
    if (!remesa) return null;
    const cobroChanged = !!changes.cuenta_cobro_id && changes.cuenta_cobro_id !== remesa.cuenta_cobro_id;
    const pagoChanged =
      !!changes.cuenta_pago_id &&
      changes.cuenta_pago_id !== remesa.cuenta_pago_id &&
      remesa.estado === 'pagada' &&
      remesa.metodo_pago === 'cuenta_propia';
    if (cobroChanged || pagoChanged) {
      this.assertDayOpen(remesa.date, m, 'cambiar la cuenta de una remesa');
      if (cobroChanged && remesa.estado !== 'anulada') {
        const caja = remesa.total_cobrado - (remesa.monto_fiado || 0);
        this.moveAccountEffect(remesa.cuenta_cobro_id, changes.cuenta_cobro_id!, caja, m);
      } else if (cobroChanged) {
        this.moveAccountEffect(remesa.cuenta_cobro_id, changes.cuenta_cobro_id!, 0, m);
      }
      if (pagoChanged) {
        this.moveAccountEffect(remesa.cuenta_pago_id, changes.cuenta_pago_id!, -remesa.monto_pago, m);
      }
      const updated: Remesa = {
        ...remesa,
        cuenta_cobro_id: cobroChanged ? changes.cuenta_cobro_id! : remesa.cuenta_cobro_id,
        cuenta_pago_id: pagoChanged ? changes.cuenta_pago_id : remesa.cuenta_pago_id,
      };
      this.persistRemesa(updated, m);
      AuditService.log({
        mode: m,
        action: 'editar',
        entity: 'remesa',
        entityId: id,
        summary: `Remesa #${remesa.numero}: cuentas cambiadas`,
        data: {
          antes: { cobro: remesa.cuenta_cobro_id, pago: remesa.cuenta_pago_id },
          despues: { cobro: updated.cuenta_cobro_id, pago: updated.cuenta_pago_id },
        },
      });
      remesa = updated;
    }
    if (changes.remitente_name) remesa = this.renameRemesaRemitente(id, changes.remitente_name, m) || remesa;
    return remesa;
  },

  // Clients (sin las marcas de borrado)
  getClients(mode?: AppMode): Client[] {
    const m = mode || this.getAppMode();
    const key = this.getClientsKey(m);
    if (typeof window !== 'undefined') {
      const item = localStorage.getItem(key);
      if (item !== null) {
        try {
          const list: Client[] = (JSON.parse(item) || [])
            .filter((c: Client) => c && !isClientTomb(c))
            .map((c: Client) => (isPhoneJustName(c.phone, c.name) ? { ...c, phone: '' } : c));
          return list.sort((a, b) =>
            (a.name || '').localeCompare(b.name || '', 'es', { sensitivity: 'base' })
          );
        } catch {
          return [];
        }
      }
    }
    saveToStorage(key, []);
    return [];
  },

  // Marcas de los clientes borrados a mano
  getClientTombs(mode?: AppMode): Client[] {
    const m = mode || this.getAppMode();
    return getFromStorage<Client[]>(this.getClientsKey(m), []).filter((c) => c && isClientTomb(c));
  },

  // Guarda la lista visible; las marcas de borrado se conservan
  saveClients(clients: Client[], mode?: AppMode, tombs?: Client[]): void {
    const m = mode || this.getAppMode();
    const sorted = [...clients.filter((c) => c && !isClientTomb(c))].sort((a, b) =>
      (a.name || '').localeCompare(b.name || '', 'es', { sensitivity: 'base' })
    );
    saveToStorage(this.getClientsKey(m), [...sorted, ...(tombs ?? this.getClientTombs(m))]);
  },

  addClient(client: Omit<Client, 'id' | 'created_at'>, mode?: AppMode): Client {
    const m = mode || this.getAppMode();
    const all = this.getClients(m);
    const upperName = (client.name || '').trim().toUpperCase();
    // Registrarlo a mano de nuevo quita la marca de borrado
    const tomb = this.getClientTombs(m).find((t) => normClientName(t.name) === upperName);
    if (tomb) {
      markAsDeleted(tomb.id);
      this.saveClients(all, m, this.getClientTombs(m).filter((t) => t.id !== tomb.id));
      SupabaseSyncService.deleteClient(tomb.id, m).catch(() => {});
    }
    const existing = all.find((c) => (c.name || '').trim().toUpperCase() === upperName);
    if (existing) {
      unmarkDeleted(existing.id);
      this.updateClient(existing.id, client, m);
      return { ...existing, ...client };
    }
    const newClient: Client = {
      ...client,
      id: 'cli-' + Date.now(),
      created_at: new Date().toISOString(),
    };
    unmarkDeleted(newClient.id);
    all.unshift(newClient);
    this.saveClients(all, m);
    SupabaseSyncService.upsertClient(newClient, m).catch(() => {});
    return newClient;
  },

  updateClient(clientId: string, updates: Partial<Client>, mode?: AppMode): void {
    const m = mode || this.getAppMode();
    const all = this.getClients(m);
    let updatedClient: Client | null = null;
    const updated = all.map((c) => {
      if (c.id === clientId) {
        updatedClient = { ...c, ...updates };
        return updatedClient;
      }
      return c;
    });
    this.saveClients(updated, m);
    if (updatedClient) {
      SupabaseSyncService.upsertClient(updatedClient, m).catch(() => {});
    }
  },

  async deleteClient(clientId: string, mode?: AppMode): Promise<void> {
    markAsDeleted(clientId);
    const m = mode || this.getAppMode();
    const all = this.getClients(m);
    const client = all.find((c) => c.id === clientId);
    const tombs = this.getClientTombs(m);
    let tomb: Client | null = null;
    if (client && normClientName(client.name)) {
      const id = clientTombId(client.name);
      unmarkDeleted(id);
      tomb = { id, name: normClientName(client.name), phone: '', current_debt: 0, created_at: new Date().toISOString() };
    }
    this.saveClients(
      all.filter((c) => c.id !== clientId),
      m,
      tomb ? [...tombs.filter((t) => t.id !== tomb!.id), tomb] : tombs
    );
    if (tomb) await SupabaseSyncService.upsertClient(tomb, m).catch(() => {});
    await SupabaseSyncService.deleteClient(clientId, m).catch(() => {});
  },

  // Suppliers & Purchases
  getSuppliers(mode?: AppMode): Supplier[] {
    const m = mode || this.getAppMode();
    const key = this.getSuppliersKey(m);
    if (typeof window !== 'undefined') {
      const item = localStorage.getItem(key);
      if (item !== null) {
        try {
          return JSON.parse(item) || [];
        } catch {
          return [];
        }
      }
    }
    saveToStorage(key, []);
    return [];
  },



  saveSuppliers(suppliers: Supplier[], mode?: AppMode): void {
    const m = mode || this.getAppMode();
    saveToStorage(this.getSuppliersKey(m), suppliers);
  },

  // La deuda ya no se suma ni se resta sobre un número guardado (eso se pisaba entre equipos):
  // se vuelve a calcular con las compras, remesas y pagos del proveedor. Llamar DESPUÉS de guardar
  // el registro que cambió. El delta se ignora y queda solo por compatibilidad.
  updateSupplierDebt(supplierId: string, _deltaUsd?: number, mode?: AppMode): void {
    this.recalcSupplierDebt(supplierId, mode || this.getAppMode());
  },

  recalcSupplierDebt(supplierId: string, mode?: AppMode): void {
    const m = mode || this.getAppMode();
    let updatedSup: Supplier | null = null;
    const updated = this.getSuppliers(m).map((s) => {
      if (s && s.id === supplierId) {
        const debt = this.getSupplierLedger(s, m).extractDebtUsd;
        if (debt === s.current_debt_usd) return s;
        updatedSup = { ...s, current_debt_usd: debt };
        return updatedSup;
      }
      return s;
    });
    if (!updatedSup) return;
    this.saveSuppliers(updated, m);
    pushSupplier(updatedSup, m).catch(() => {});
  },

  recalcAllSupplierDebts(mode?: AppMode): void {
    const m = mode || this.getAppMode();
    const changed: Supplier[] = [];
    const updated = this.getSuppliers(m).map((s) => {
      if (!s) return s;
      const debt = this.getSupplierLedger(s, m).extractDebtUsd;
      if (debt === s.current_debt_usd) return s;
      const next = { ...s, current_debt_usd: debt };
      changed.push(next);
      return next;
    });
    if (changed.length === 0) return;
    this.saveSuppliers(updated, m);
    changed.forEach((s) => pushSupplier(s, m).catch(() => {}));
  },

  // Deja anotado en el extracto un ajuste de saldo (deuda inicial o corrección). Es un registro más,
  // así que viaja entre equipos y no se pierde. Positivo = le debemos más; negativo = menos.
  addSupplierAdjustment(supplierId: string, amountUsd: number, reason: string, mode?: AppMode): SupplierPurchase | null {
    const m = mode || this.getAppMode();
    const amount = Math.round((Number(amountUsd) || 0) * 100) / 100;
    if (!amount) return null;
    const sup = this.getSuppliers(m).find((s) => s.id === supplierId);
    if (!sup) throw new Error('No se encontró el proveedor.');
    const adj: SupplierPurchase = {
      id: 'adj-' + Date.now(),
      date: localDateStr(),
      supplier_id: sup.id,
      supplier_name: sup.name,
      currency: 'USD' as SupplierPurchase['currency'],
      quantity: 0,
      buy_price: 0,
      cost_usd: amount,
      credited_amount: 0,
      account_id: '',
      notes: (reason || '').trim() || 'Ajuste de saldo',
      created_at: new Date().toISOString(),
    };
    unmarkDeleted(adj.id);
    const all = this.getSupplierPurchases(m);
    all.unshift(adj);
    saveToStorage(this.getSupplierPurchasesKey(m), all);
    SupabaseSyncService.upsertSupplierPurchase(adj, m).catch(() => {});
    AuditService.log({
      mode: m,
      action: 'crear',
      entity: 'proveedor',
      entityId: sup.id,
      summary: `Ajuste de saldo a ${sup.name}: ${amount > 0 ? '+' : ''}${amount} USD`,
      reason: adj.notes,
      data: adj,
    });
    this.recalcSupplierDebt(sup.id, m);
    return adj;
  },

  addSupplier(supplier: Omit<Supplier, 'id' | 'created_at'>, mode?: AppMode): Supplier {
    const m = mode || this.getAppMode();
    const all = this.getSuppliers(m);
    const initialDebt = Number(supplier.current_debt_usd) || 0;
    const newSupplier: Supplier = {
      ...supplier,
      current_debt_usd: 0,
      id: 'sup-' + Date.now(),
      created_at: new Date().toISOString(),
    };
    unmarkDeleted(newSupplier.id);
    all.unshift(newSupplier);
    this.saveSuppliers(all, m);
    pushSupplier(newSupplier, m).catch(() => {});
    if (initialDebt) {
      this.addSupplierAdjustment(newSupplier.id, initialDebt, 'Deuda inicial', m);
      return this.getSuppliers(m).find((s) => s.id === newSupplier.id) || newSupplier;
    }
    return newSupplier;
  },

  // Cambiar la deuda desde Editar no reescribe el número: deja un ajuste en el extracto por la diferencia
  updateSupplier(supplierId: string, updates: Partial<Supplier>, mode?: AppMode): void {
    const m = mode || this.getAppMode();
    const { current_debt_usd: wantedDebt, ...rest } = updates;
    let updatedSup: Supplier | null = null;
    const updated = this.getSuppliers(m).map((s) => {
      if (s.id === supplierId) {
        updatedSup = { ...s, ...rest };
        return updatedSup;
      }
      return s;
    });
    if (!updatedSup) return;
    this.saveSuppliers(updated, m);
    pushSupplier(updatedSup, m).catch(() => {});
    if (wantedDebt !== undefined && wantedDebt !== null) {
      const current = this.getSupplierLedger(updatedSup, m).extractDebtUsd;
      const diff = Math.round(((Number(wantedDebt) || 0) - current) * 100) / 100;
      if (diff) this.addSupplierAdjustment(supplierId, diff, 'Ajuste de saldo desde Editar', m);
      else this.recalcSupplierDebt(supplierId, m);
    }
  },

  // Saldo del proveedor según su extracto: compras (menos lo abonado al comprar) + remesas que
  // pagó como aliado − pagos. Sirve para revisar si la deuda guardada se desincronizó.
  getSupplierLedger(
    supplier: Pick<Supplier, 'id' | 'name' | 'current_debt_usd'>,
    mode?: AppMode
  ): {
    purchasesUsd: number;
    creditedUsd: number;
    remesasUsd: number;
    remesasCount: number;
    paymentsUsd: number;
    extractDebtUsd: number;
    storedDebtUsd: number;
    differenceUsd: number;
  } {
    const m = mode || this.getAppMode();
    const name = (supplier.name || '').trim().toUpperCase();
    const mine = (r: { supplier_id?: string; supplier_name?: string }) =>
      r.supplier_id === supplier.id || (!!r.supplier_name && r.supplier_name.trim().toUpperCase() === name);
    const purchases = this.getSupplierPurchases(m).filter((p) => p && mine(p));
    const payments = this.getSupplierPayments(m).filter((p) => p && mine(p));
    const remesas = this.getRemesas(m).filter(
      (r) => r && r.estado === 'pagada' && r.metodo_pago === 'aliado' && r.aliado_id === supplier.id
    );
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const purchasesUsd = r2(purchases.reduce((s, p) => s + (Number(p.cost_usd) || 0), 0));
    const creditedUsd = r2(purchases.reduce((s, p) => s + (Number(p.credited_amount) || 0), 0));
    const remesasUsd = r2(remesas.reduce((s, r) => s + (Number(r.costo_usd) || 0), 0));
    const paymentsUsd = r2(payments.reduce((s, p) => s + (Number(p.amount_usd) || 0), 0));
    const extractDebtUsd = r2(purchasesUsd - creditedUsd + remesasUsd - paymentsUsd);
    const storedDebtUsd = r2(Number(supplier.current_debt_usd) || 0);
    return {
      purchasesUsd,
      creditedUsd,
      remesasUsd,
      remesasCount: remesas.length,
      paymentsUsd,
      extractDebtUsd,
      storedDebtUsd,
      differenceUsd: r2(storedDebtUsd - extractDebtUsd),
    };
  },

  // Solo ADMIN: deja la deuda guardada igual al saldo del extracto, con motivo en la bitácora.
  // No mueve cuentas ni registros: solo corrige el número de la deuda.
  reconcileSupplierDebt(supplierId: string, reason: string, mode?: AppMode): number {
    const m = mode || this.getAppMode();
    if (!isActorAdmin()) throw new Error('Solo un ADMIN puede cuadrar la deuda de un proveedor.');
    const motivo = (reason || '').trim();
    if (!motivo) throw new Error('Hace falta un motivo.');
    const sup = this.getSuppliers(m).find((s) => s.id === supplierId);
    if (!sup) throw new Error('No se encontró el proveedor.');
    const ledger = this.getSupplierLedger(sup, m);
    this.recalcSupplierDebt(supplierId, m);
    AuditService.log({
      mode: m,
      action: 'editar',
      entity: 'proveedor',
      entityId: supplierId,
      summary: `Deuda de ${sup.name} cuadrada con el extracto: de ${ledger.storedDebtUsd} a ${ledger.extractDebtUsd} USD`,
      reason: motivo,
      data: { antes: ledger.storedDebtUsd, despues: ledger.extractDebtUsd, ledger },
    });
    return ledger.extractDebtUsd;
  },

  // Borrar un proveedor solo quita su ficha: sus compras, pagos y remesas se quedan guardados,
  // así que se puede recuperar con todo su historial (ver getDeletedSuppliers / restoreSupplier).
  async deleteSupplier(supplierId: string, mode?: AppMode): Promise<void> {
    const m = mode || this.getAppMode();
    const all = this.getSuppliers(m);
    const sup = all.find((s) => s && s.id === supplierId);
    markAsDeleted(supplierId);
    const updated = all.filter((s) => s.id !== supplierId);
    this.saveSuppliers(updated, m);
    if (sup) {
      AuditService.log({
        mode: m,
        action: 'eliminar',
        entity: 'proveedor',
        entityId: sup.id,
        summary: `Proveedor eliminado: ${sup.name}`,
        data: sup,
      });
    }
    await SupabaseSyncService.deleteSupplier(supplierId, m).catch(() => {});
    await SupabaseSyncService.deleteSupplier(SUPPLIER_RESTORED_PREFIX + supplierId, m).catch(() => {});
  },

  // Proveedores que ya no están en la lista pero dejaron compras, pagos o remesas guardadas
  getDeletedSuppliers(mode?: AppMode): DeletedSupplierInfo[] {
    const m = mode || this.getAppMode();
    const suppliers = this.getSuppliers(m).filter(Boolean);
    const liveIds = new Set(suppliers.map((s) => s.id));
    const liveNames = new Set(suppliers.map((s) => (s.name || '').trim().toUpperCase()));
    const found = new Map<string, DeletedSupplierInfo>();
    const touch = (id: string | undefined, name: string | undefined, kind: 'compras' | 'pagos' | 'remesas', when: string) => {
      if (!id || liveIds.has(id) || id.startsWith(SUPPLIER_RESTORED_PREFIX)) return;
      const cleanName = (name || '').trim();
      let info = found.get(id);
      if (!info) {
        info = { id, name: cleanName, compras: 0, pagos: 0, remesas: 0, lastDate: '' };
        found.set(id, info);
      }
      info[kind] += 1;
      if (when && when > info.lastDate) {
        info.lastDate = when;
        if (cleanName) info.name = cleanName;
      } else if (!info.name && cleanName) {
        info.name = cleanName;
      }
    };
    this.getSupplierPurchases(m).forEach((p) => p && touch(p.supplier_id, p.supplier_name, 'compras', p.date || ''));
    this.getSupplierPayments(m).forEach((p) => p && touch(p.supplier_id, p.supplier_name, 'pagos', p.date || ''));
    this.getRemesas(m).forEach(
      (r) => r && r.metodo_pago === 'aliado' && touch(r.aliado_id, r.aliado_name, 'remesas', r.fecha_pago || r.date || '')
    );
    return Array.from(found.values())
      // Si ya hay otro proveedor activo con ese nombre, su extracto ya cuenta esos registros
      .filter((d) => d.name && !liveNames.has(d.name.toUpperCase()))
      .sort((a, b) => b.lastDate.localeCompare(a.lastDate));
  },

  // Vuelve a crear la ficha con el mismo id: compras, pagos y remesas vuelven a quedar enlazadas
  restoreSupplier(info: Pick<DeletedSupplierInfo, 'id' | 'name'>, mode?: AppMode): Supplier {
    const m = mode || this.getAppMode();
    const existing = this.getSuppliers(m).find((s) => s && s.id === info.id);
    if (existing) return existing;
    // Si se borró desde esta versión, la bitácora guardó la ficha completa (tipo y datos de pago)
    const prev = AuditService.getEntries(m).find(
      (e) => e.entity === 'proveedor' && e.action === 'eliminar' && e.entity_id === info.id && e.data
    )?.data as Partial<Supplier> | undefined;
    const restored: Supplier = {
      id: info.id,
      name: (prev?.name || info.name || '').trim(),
      type: prev?.type || '-',
      contact_info: prev?.contact_info || '',
      notes: prev?.notes,
      current_debt_usd: 0,
      created_at: prev?.created_at || new Date().toISOString(),
    };
    unmarkDeleted(info.id);
    const all = this.getSuppliers(m);
    all.unshift(restored);
    this.saveSuppliers(all, m);
    pushSupplier(restored, m).catch(() => {});
    SupabaseSyncService.upsertSupplier(
      {
        id: SUPPLIER_RESTORED_PREFIX + info.id,
        name: restored.name,
        type: '-',
        contact_info: 'Marca interna: proveedor recuperado (no borrar)',
        current_debt_usd: 0,
      },
      m
    ).catch(() => {});
    AuditService.log({
      mode: m,
      action: 'crear',
      entity: 'proveedor',
      entityId: restored.id,
      summary: `Proveedor recuperado: ${restored.name}`,
      data: restored,
    });
    this.recalcSupplierDebt(restored.id, m);
    return this.getSuppliers(m).find((s) => s.id === restored.id) || restored;
  },

  getSupplierPurchases(mode?: AppMode): SupplierPurchase[] {
    const m = mode || this.getAppMode();
    return getFromStorage<SupplierPurchase[]>(this.getSupplierPurchasesKey(m), []);
  },

  addSupplierPurchase(
    purchase: Omit<SupplierPurchase, 'id' | 'created_at'>,
    mode?: AppMode,
    opts?: { id?: string }
  ): SupplierPurchase {
    const m = mode || this.getAppMode();
    this.assertDayOpen(purchase.date, m, 'registrar una compra a proveedor');
    const all = this.getSupplierPurchases(m);
    const newPurchase: SupplierPurchase = {
      ...purchase,
      id: opts?.id || 'pur-' + Date.now(),
      created_at: new Date().toISOString(),
    };
    unmarkDeleted(newPurchase.id);
    all.unshift(newPurchase);
    saveToStorage(this.getSupplierPurchasesKey(m), all);

    const netDebtIncrease = newPurchase.cost_usd - newPurchase.credited_amount;
    this.updateSupplierDebt(newPurchase.supplier_id, netDebtIncrease, m);

    if (newPurchase.account_id && newPurchase.quantity > 0) {
      this.updateAccountBalance(newPurchase.account_id, newPurchase.quantity, m);
    }

    SupabaseSyncService.upsertSupplierPurchase(newPurchase, m).catch(() => {});
    AuditService.log({
      mode: m,
      action: 'crear',
      entity: 'compra_proveedor',
      entityId: newPurchase.id,
      summary: `Compra a ${newPurchase.supplier_name}: ${newPurchase.quantity} ${newPurchase.currency} por ${newPurchase.cost_usd} USD`,
      data: newPurchase,
    });
    return newPurchase;
  },

  getSupplierPayments(mode?: AppMode): SupplierPayment[] {
    const m = mode || this.getAppMode();
    return getFromStorage<SupplierPayment[]>(this.getSupplierPaymentsKey(m), []);
  },

  addSupplierPayment(
    payment: Omit<SupplierPayment, 'id' | 'created_at'>,
    mode?: AppMode,
    opts?: {
      id?: string;
      // Solo en Detal: anota también en el Mayor el abono del cliente que representa a Detal
      mayorMirror?: { client_name: string; account_id: string; amount_currency: number };
    }
  ): SupplierPayment {
    const m = mode || this.getAppMode();
    this.assertDayOpen(payment.date, m, 'registrar un pago a proveedor');
    const mirror = m === 'detal' ? opts?.mayorMirror : undefined;
    if (mirror) {
      if (!(mirror.client_name || '').trim()) throw new Error('Elige el cliente del Mayor que representa a Detal.');
      if (!this.getAccounts('mayor').some((a) => a.id === mirror.account_id))
        throw new Error('No se encontró la cuenta del Mayor donde entró el dinero.');
      this.assertDayOpen(payment.date, 'mayor', 'registrar el abono enlazado en el Mayor');
    }
    const all = this.getSupplierPayments(m);
    const commission = Number(payment.commission_usd) > 0 ? Number(payment.commission_usd) : 0;
    const newPayment: SupplierPayment = {
      ...payment,
      commission_usd: commission > 0 ? commission : undefined,
      id: opts?.id || 'pay-' + Date.now(),
      created_at: new Date().toISOString(),
    };

    // La comisión del banco/wallet es un gasto aparte: sale de la misma cuenta pero no baja la deuda
    if (commission > 0) {
      const acc = newPayment.account_id
        ? this.getAccounts(m).find((a) => a.id === newPayment.account_id)
        : undefined;
      const exp = this.addExpense(
        {
          date: newPayment.date,
          type: 'egreso',
          description: `[COMISIÓN PAGO PROVEEDOR] ${newPayment.supplier_name}${
            newPayment.reference ? ' - Ref: ' + newPayment.reference : ''
          }`,
          amount: commission,
          currency: acc?.currency || 'USD',
          concept: 'COMISIONES BANCARIAS',
          account_id: newPayment.account_id || undefined,
          amount_usd: commission,
        },
        m
      );
      newPayment.commission_expense_id = exp.id;
    }
    unmarkDeleted(newPayment.id);
    all.unshift(newPayment);
    saveToStorage(this.getSupplierPaymentsKey(m), all);

    this.updateSupplierDebt(newPayment.supplier_id, -newPayment.amount_usd, m);

    const outOfAccount = supplierPaymentOutOfAccount(newPayment);
    if (newPayment.account_id && outOfAccount > 0) {
      this.updateAccountBalance(newPayment.account_id, -outOfAccount, m);
    }

    if (mirror) {
      const mayorAcc = this.getAccounts('mayor').find((a) => a.id === mirror.account_id);
      const mayorClient = mirror.client_name.trim().toUpperCase();
      if (!this.getClients('mayor').some((c) => c && (c.name || '').trim().toUpperCase() === mayorClient)) {
        this.addClient({ name: mayorClient }, 'mayor');
      }
      const amountCurr = Number(mirror.amount_currency) > 0 ? Number(mirror.amount_currency) : newPayment.amount_usd;
      this.addDebtPayment(
        {
          debtor_id: '',
          client_name: mayorClient,
          date: newPayment.date,
          amount: newPayment.amount_usd,
          currency: (mayorAcc?.currency || 'USD') as DebtPayment['currency'],
          amount_currency: amountCurr,
          exchange_rate: newPayment.amount_usd > 0 ? Number((amountCurr / newPayment.amount_usd).toFixed(6)) : 1,
          account_id: mirror.account_id,
          notes: `Abono de Detal a ${newPayment.supplier_name}${newPayment.reference ? ' - ' + newPayment.reference : ''}`,
        },
        'mayor',
        { id: mayorDebtPaymentIdFor(newPayment.id) }
      );
    }

    SupabaseSyncService.upsertSupplierPayment(newPayment, m).catch(() => {});
    AuditService.log({
      mode: m,
      action: 'crear',
      entity: 'pago_proveedor',
      entityId: newPayment.id,
      summary: `Pago a proveedor ${newPayment.supplier_name}: ${newPayment.amount_usd}${
        commission > 0 ? ` (+ comisión ${commission})` : ''
      }`,
      data: newPayment,
    });
    return newPayment;
  },

  // Quitar una copia repetida que llegó por sincronización: borra el registro SIN mover saldos de cuentas,
  // porque esa copia nunca los movió. La deuda del proveedor se recalcula sin ella. Solo ADMIN, con motivo.
  async removeDuplicateRecord(kind: 'traspaso' | 'compra_proveedor', id: string, reason: string, mode?: AppMode): Promise<void> {
    const m = mode || this.getAppMode();
    if (!isActorAdmin()) throw new Error('Solo un ADMIN puede quitar copias repetidas.');
    const motivo = (reason || '').trim();
    if (!motivo) throw new Error('Hace falta un motivo.');
    const key = kind === 'traspaso' ? this.getTransfersKey(m) : this.getSupplierPurchasesKey(m);
    const all = getFromStorage<{ id: string; date: string }[]>(key, []);
    const rec = all.find((r) => r && r.id === id);
    if (!rec) return;
    this.assertDayOpen(rec.date, m, 'quitar una copia repetida');
    AuditService.log({
      mode: m,
      action: 'eliminar',
      entity: kind,
      entityId: id,
      summary: `Quitada copia repetida del ${rec.date} (sin mover saldos ni deudas)`,
      reason: motivo,
      data: rec,
    });
    markAsDeleted(id);
    saveToStorage(
      key,
      all.filter((r) => r && r.id !== id),
    );
    if (kind === 'traspaso') await SupabaseSyncService.deleteTransfer(id, m).catch(() => {});
    else {
      const sup = (rec as { supplier_id?: string }).supplier_id;
      if (sup) this.recalcSupplierDebt(sup, m);
      await SupabaseSyncService.deleteSupplierPurchase(id, m).catch(() => {});
    }
  },

  async deleteSupplierPurchase(id: string, mode?: AppMode, opts?: { fromLinkedSale?: boolean }): Promise<void> {
    const m = mode || this.getAppMode();
    const all = this.getSupplierPurchases(m);
    const purchase = all.find((p) => p.id === id);
    if (purchase && id.startsWith('pur-vm-') && !opts?.fromLinkedSale) {
      throw new Error(
        'Esta deuda viene de una venta de Detal que salió por el Mayor. Para quitarla, anula esa venta en Ventas.'
      );
    }
    if (purchase) {
      this.assertDayOpen(purchase.date, m, 'anular una compra a proveedor');
      AuditService.log({
        mode: m,
        action: 'eliminar',
        entity: 'compra_proveedor',
        entityId: id,
        summary: 'Anulado registro del ' + purchase.date,
        data: purchase,
      });
    }
    markAsDeleted(id);
    if (purchase) {
      if (purchase.account_id && purchase.quantity > 0) {
        this.updateAccountBalance(purchase.account_id, -purchase.quantity, m);
      }
    }
    saveToStorage(this.getSupplierPurchasesKey(m), all.filter((p) => p.id !== id));
    if (purchase) this.recalcSupplierDebt(purchase.supplier_id, m);
    await SupabaseSyncService.deleteSupplierPurchase(id, m).catch(() => {});
  },

  async deleteSupplierPayment(id: string, mode?: AppMode, opts?: { fromLinked?: boolean }): Promise<void> {
    const m = mode || this.getAppMode();
    const all = this.getSupplierPayments(m);
    const payment = all.find((p) => p.id === id);
    if (payment && !opts?.fromLinked && detalTxIdFromSupplierPayment(id)) {
      throw new Error('Este abono viene de una venta "Cobrado en el Mayor". Para quitarlo, anula esa venta en Ventas.');
    }
    if (payment && !opts?.fromLinked && debtPaymentIdFromSupplierPayment(id)) {
      throw new Error('Este abono viene de un abono de cliente "Cobrado en el Mayor". Para quitarlo, anula ese abono en Deudores.');
    }
    const mirrorPay =
      payment && m === 'detal'
        ? this.getDebtPayments('mayor').find((p) => p.id === mayorDebtPaymentIdFor(id))
        : undefined;
    if (payment) {
      this.assertDayOpen(payment.date, m, 'anular un pago a proveedor');
      if (mirrorPay) this.assertDayOpen(mirrorPay.date, 'mayor', 'anular el abono enlazado en el Mayor');
      AuditService.log({
        mode: m,
        action: 'eliminar',
        entity: 'pago_proveedor',
        entityId: id,
        summary: 'Anulado registro del ' + payment.date,
        data: payment,
      });
    }
    markAsDeleted(id);
    if (payment) {
      const outOfAccount = supplierPaymentOutOfAccount(payment);
      if (payment.account_id && outOfAccount > 0) {
        this.updateAccountBalance(payment.account_id, outOfAccount, m);
      }
    }
    saveToStorage(this.getSupplierPaymentsKey(m), all.filter((p) => p.id !== id));
    if (payment) this.recalcSupplierDebt(payment.supplier_id, m);
    await SupabaseSyncService.deleteSupplierPayment(id, m).catch(() => {});
    if (mirrorPay) await this.deleteDebtPayment(mirrorPay.id, 'mayor', undefined, { fromLinked: true });
  },

  // Detal Transactions (Ventas Cripto / Dólar) - 100% aisladas por modo
  getTransactionsDetal(mode?: AppMode): TransactionDetal[] {
    const m = mode || this.getAppMode();
    this.migrateOldDataIfNeeded();
    return getFromStorage<TransactionDetal[]>(this.getTransactionsDetalKey(m), []);
  },

  addTransactionDetal(tx: Omit<TransactionDetal, 'id' | 'created_at'>, mode?: AppMode): TransactionDetal {
    const m = mode || this.getAppMode();
    this.assertDayOpen(tx.date, m, 'registrar una venta');
    const all = this.getTransactionsDetal(m);
    const newTx: TransactionDetal = {
      ...tx,
      id: 'detal-' + Date.now(),
      created_at: new Date().toISOString(),
    };
    unmarkDeleted(newTx.id);
    all.unshift(newTx);
    saveToStorage(this.getTransactionsDetalKey(m), all);

    if (newTx.received_account_id && newTx.received_account_id !== 'POR_COBRAR' && newTx.amount_received > 0) {
      this.updateAccountBalance(newTx.received_account_id, newTx.amount_received, m);
    }
    if (newTx.paid_account_id && newTx.usdt_amount > 0) {
      const totalOut = newTx.usdt_amount + (newTx.bank_fee || 0);
      this.updateAccountBalance(newTx.paid_account_id, -totalOut, m);
    }

    const unpaid = Number(((newTx.total_to_pay || 0) - (newTx.amount_received || 0)).toFixed(2));
    if (unpaid > 0) {
      this.increaseClientDebt(newTx.client_name, unpaid, m);
    }

    SupabaseSyncService.upsertTransactionDetal(newTx, m).catch(() => {});
    AuditService.log({
      mode: m,
      action: 'crear',
      entity: 'venta_detal',
      entityId: newTx.id,
      summary: `Venta detal a ${newTx.client_name}: ${newTx.usdt_amount} USDT, cobrado ${newTx.amount_received}, ganancia ${newTx.profit_usd} USD`,
      data: newTx,
    });
    return newTx;
  },

  async deleteTransactionDetal(id: string, mode?: AppMode): Promise<void> {
    const m = mode || this.getAppMode();
    const all = this.getTransactionsDetal(m);
    const tx = all.find((t) => t.id === id);
    if (tx) {
      this.assertDayOpen(tx.date, m, 'anular una venta');
      AuditService.log({
        mode: m,
        action: 'eliminar',
        entity: 'venta_detal',
        entityId: id,
        summary: 'Anulado registro del ' + tx.date,
        data: tx,
      });
    }
    markAsDeleted(id);
    if (tx) {
      const unpaid = Number(((tx.total_to_pay || 0) - (tx.amount_received || 0)).toFixed(2));
      if (unpaid > 0) {
        this.increaseClientDebt(tx.client_name, -unpaid, m);
      }
      if (tx.received_account_id && tx.received_account_id !== 'POR_COBRAR' && tx.amount_received > 0) {
        this.updateAccountBalance(tx.received_account_id, -tx.amount_received, m);
      }
      if (tx.paid_account_id && tx.usdt_amount > 0) {
        const totalOut = tx.usdt_amount + (tx.bank_fee || 0);
        this.updateAccountBalance(tx.paid_account_id, totalOut, m);
      }
    }
    saveToStorage(this.getTransactionsDetalKey(m), all.filter((t) => t.id !== id));
    await SupabaseSyncService.deleteTransactionDetal(id, m).catch(() => {});
  },

  // Mayor Transactions (Ventas Monedas Regionales) - 100% aisladas por modo
  getTransactionsMayor(mode?: AppMode): TransactionMayor[] {
    const m = mode || this.getAppMode();
    this.migrateOldDataIfNeeded();
    return getFromStorage<TransactionMayor[]>(this.getTransactionsMayorKey(m), []);
  },

  addTransactionMayor(
    tx: Omit<TransactionMayor, 'id' | 'created_at'>,
    mode?: AppMode,
    opts?: { id?: string }
  ): TransactionMayor {
    const m = mode || this.getAppMode();
    this.assertDayOpen(tx.date, m, 'registrar una venta');
    const all = this.getTransactionsMayor(m);
    const newTx: TransactionMayor = {
      ...tx,
      id: opts?.id || 'mayor-' + Date.now(),
      created_at: new Date().toISOString(),
    };
    unmarkDeleted(newTx.id);
    all.unshift(newTx);
    saveToStorage(this.getTransactionsMayorKey(m), all);

    if (newTx.paid_account_id && !isViaMayor(newTx.paid_account_id) && newTx.amount_ves > 0) {
      const accounts = this.getAccounts(m);
      const paidAcc = accounts.find((a) => a.id === newTx.paid_account_id);
      const totalOut = newTx.amount_ves + commissionOutOfAccount(newTx, paidAcc?.currency);
      this.updateAccountBalance(newTx.paid_account_id, -totalOut, m);
    }
    const receivedAmt = newTx.amount_received !== undefined ? newTx.amount_received : 0;
    if (
      newTx.received_account_id &&
      newTx.received_account_id !== 'POR_COBRAR' &&
      !isCobroMayor(newTx.received_account_id) &&
      receivedAmt > 0
    ) {
      this.updateAccountBalance(newTx.received_account_id, receivedAmt, m);
    }

    const unpaid = Number(((newTx.total_to_pay || 0) - receivedAmt).toFixed(2));
    if (unpaid > 0) {
      this.increaseClientDebt(newTx.client_name, unpaid, m);
    }

    SupabaseSyncService.upsertTransactionMayor(newTx, m).catch(() => {});
    AuditService.log({
      mode: m,
      action: 'crear',
      entity: 'venta_mayor',
      entityId: newTx.id,
      summary: `Venta mayor a ${newTx.client_name}: ${newTx.amount_ves} ${newTx.currency || 'VES'}, ganancia ${newTx.profit_usd} USD`,
      data: newTx,
    });
    return newTx;
  },

  // Venta de Detal "Cobrado en el Mayor" (ver lib/via-mayor.ts): el cobro cuenta como abono al
  // proveedor que representa al Mayor y en el Mayor entra el abono del cliente que representa a Detal.
  // Se llama después de guardar la venta; si falla, se anula la venta para no dejar un lado sin el otro.
  linkCobroMayor(
    detalTx: TransactionMayor,
    link: { supplierId: string; mayorClientName: string; mayorAccountId: string; amountCurrency: number }
  ): SupplierPayment {
    try {
      const supplier = this.getSuppliers('detal').find((s) => s && s.id === link.supplierId);
      if (!supplier) throw new Error('Elige el proveedor de Detal que representa al Mayor.');
      const received = Number(detalTx.amount_received) || 0;
      if (!(received > 0)) throw new Error('Escribe cuánto pagó el cliente en la cuenta del Mayor.');
      return this.addSupplierPayment(
        {
          date: detalTx.date,
          supplier_id: supplier.id,
          supplier_name: supplier.name,
          amount_usd: received,
          reference: `Cobro de ${detalTx.client_name} en cuenta del Mayor`,
        },
        'detal',
        {
          id: supplierPaymentIdFor(detalTx.id),
          mayorMirror: {
            client_name: link.mayorClientName,
            account_id: link.mayorAccountId,
            amount_currency: link.amountCurrency,
          },
        }
      );
    } catch (err) {
      this.deleteTransactionMayor(detalTx.id, 'detal').catch(() => {});
      throw err;
    }
  },

  // Abono de un cliente de Detal que pagó en una cuenta del Mayor: baja su deuda en Detal sin subir
  // ninguna cuenta de Detal, cuenta como abono al proveedor (el Mayor) y en el Mayor entra el abono
  // del cliente que representa a Detal en esa cuenta.
  addAbonoCobroMayor(
    payment: Omit<DebtPayment, 'id' | 'created_at' | 'account_id'>,
    link: { supplierId: string; mayorClientName: string; mayorAccountId: string; mayorAmountCurrency: number }
  ): DebtPayment {
    const supplier = this.getSuppliers('detal').find((s) => s && s.id === link.supplierId);
    if (!supplier) throw new Error('Elige el proveedor de Detal que representa al Mayor.');
    if (!(link.mayorClientName || '').trim()) throw new Error('Elige el cliente del Mayor que representa a Detal.');
    if (!this.getAccounts('mayor').some((a) => a.id === link.mayorAccountId))
      throw new Error('No se encontró la cuenta del Mayor donde entró el dinero.');
    this.assertDayOpen(payment.date, 'detal', 'registrar un abono');
    this.assertDayOpen(payment.date, 'mayor', 'registrar el abono enlazado en el Mayor');
    const saved = this.addDebtPayment({ ...payment, account_id: COBRO_MAYOR }, 'detal');
    try {
      this.addSupplierPayment(
        {
          date: saved.date,
          supplier_id: supplier.id,
          supplier_name: supplier.name,
          amount_usd: saved.amount,
          reference: `Abono de ${saved.client_name} cobrado en cuenta del Mayor`,
        },
        'detal',
        {
          id: supplierPaymentIdForAbono(saved.id),
          mayorMirror: {
            client_name: link.mayorClientName,
            account_id: link.mayorAccountId,
            amount_currency: link.mayorAmountCurrency,
          },
        }
      );
    } catch (err) {
      this.deleteDebtPayment(saved.id, 'detal').catch(() => {});
      throw err;
    }
    return saved;
  },

  // Venta de Detal cuya transferencia sale de una cuenta del Mayor (ver lib/via-mayor.ts).
  // Anota tres cosas enlazadas: la venta en Detal (sin cuenta de salida), la deuda con el proveedor
  // que representa al Mayor y una venta por cobrar en el Mayor al cliente que representa a Detal.
  addVentaViaMayor(input: {
    detalTx: Omit<TransactionMayor, 'id' | 'created_at' | 'paid_account_id' | 'commission_account'>;
    supplierId: string;
    mayorClientName: string;
    mayorAccountId: string;
    costUsd: number;
    mayorBuyPrice?: number;
  }): TransactionMayor {
    const { detalTx, supplierId, mayorAccountId } = input;
    const costUsd = Number((Number(input.costUsd) || 0).toFixed(2));
    const mayorClient = (input.mayorClientName || '').trim().toUpperCase();
    const supplier = this.getSuppliers('detal').find((s) => s && s.id === supplierId);
    if (!supplier) throw new Error('Elige el proveedor de Detal que representa al Mayor.');
    if (!mayorClient) throw new Error('Elige el cliente del Mayor que representa a Detal.');
    const mayorAcc = this.getAccounts('mayor').find((a) => a.id === mayorAccountId);
    if (!mayorAcc) throw new Error('No se encontró la cuenta del Mayor de donde sale el dinero.');
    if (!(costUsd > 0)) throw new Error('Falta la tasa de compra (lo que cobra el Mayor) para calcular la deuda.');
    this.assertDayOpen(detalTx.date, 'detal', 'registrar una venta');
    this.assertDayOpen(detalTx.date, 'mayor', 'registrar la venta enlazada en el Mayor');

    const id = 'mayor-' + Date.now();
    const currency = detalTx.currency || 'VES';
    const saved = this.addTransactionMayor({ ...detalTx, paid_account_id: VIA_MAYOR }, 'detal', { id });
    try {
      this.addSupplierPurchase(
        {
          date: detalTx.date,
          supplier_id: supplier.id,
          supplier_name: supplier.name,
          currency: currency as SupplierPurchase['currency'],
          quantity: detalTx.amount_ves,
          buy_price: detalTx.buy_price,
          cost_usd: costUsd,
          credited_amount: 0,
          notes: `Venta de Detal a ${detalTx.client_name}: sale por el Mayor (${mayorAcc.name || mayorAcc.bank_name})`,
        },
        'detal',
        { id: purchaseIdFor(id) }
      );

      if (!this.getClients('mayor').some((c) => c && (c.name || '').trim().toUpperCase() === mayorClient)) {
        this.addClient({ name: mayorClient }, 'mayor');
      }
      const mayorBuy = Number(input.mayorBuyPrice) || 0;
      const mayorCost = mayorBuy > 0 ? usdFromAmount(currency, detalTx.amount_ves, mayorBuy) : costUsd;
      this.addTransactionMayor(
        {
          date: detalTx.date,
          client_name: mayorClient,
          currency,
          amount_ves: detalTx.amount_ves,
          buy_price: mayorBuy > 0 ? mayorBuy : detalTx.buy_price,
          sell_price: detalTx.buy_price,
          total_to_pay: costUsd,
          received_account_id: 'POR_COBRAR',
          amount_received: 0,
          payment_status: 'PENDIENTE',
          paid_account_id: mayorAccountId,
          commission: 0,
          profit_usd: Number((costUsd - mayorCost).toFixed(4)),
          reference: detalTx.reference,
          notes: `Venta de Detal a ${detalTx.client_name}: sale por el Mayor`,
        },
        'mayor',
        { id: mayorTxIdFor(id) }
      );
    } catch (err) {
      // Si algo falla a mitad, se deshace lo anotado para no dejar un lado sin el otro
      this.deleteTransactionMayor(id, 'detal').catch(() => {});
      throw err;
    }
    return saved;
  },

  async deleteTransactionMayor(id: string, mode?: AppMode, opts?: { fromLinkedSale?: boolean }): Promise<void> {
    const m = mode || this.getAppMode();
    const all = this.getTransactionsMayor(m);
    const tx = all.find((t) => t.id === id);
    // Venta enlazada Detal ↔ Mayor: se anulan juntas (la de Detal, su deuda con el proveedor y la del Mayor)
    if (tx && !opts?.fromLinkedSale) {
      const detalId = m === 'mayor' ? detalTxIdFromMayorTx(id) : null;
      if (m === 'detal' && (isViaMayor(tx.paid_account_id) || isCobroMayor(tx.received_account_id))) {
        const mayorTx = this.getTransactionsMayor('mayor').find((t) => t.id === mayorTxIdFor(id));
        const cobroPay = this.getSupplierPayments('detal').find((p) => p.id === supplierPaymentIdFor(id));
        const cobroMirror = cobroPay
          ? this.getDebtPayments('mayor').find((p) => p.id === mayorDebtPaymentIdFor(cobroPay.id))
          : undefined;
        this.assertDayOpen(tx.date, 'detal', 'anular una venta');
        if (mayorTx) this.assertDayOpen(mayorTx.date, 'mayor', 'anular la venta enlazada en el Mayor');
        if (cobroMirror) this.assertDayOpen(cobroMirror.date, 'mayor', 'anular el abono enlazado en el Mayor');
        await this.deleteTransactionMayor(id, 'detal', { fromLinkedSale: true });
        if (this.getSupplierPurchases('detal').some((p) => p.id === purchaseIdFor(id))) {
          await this.deleteSupplierPurchase(purchaseIdFor(id), 'detal', { fromLinkedSale: true });
        }
        if (mayorTx) await this.deleteTransactionMayor(mayorTx.id, 'mayor', { fromLinkedSale: true });
        if (cobroPay) await this.deleteSupplierPayment(cobroPay.id, 'detal', { fromLinked: true });
        return;
      }
      if (detalId) {
        const detalTx = this.getTransactionsMayor('detal').find((t) => t.id === detalId);
        if (detalTx) {
          await this.deleteTransactionMayor(detalId, 'detal');
          return;
        }
      }
    }
    if (tx) {
      this.assertDayOpen(tx.date, m, 'anular una venta');
      AuditService.log({
        mode: m,
        action: 'eliminar',
        entity: 'venta_mayor',
        entityId: id,
        summary: 'Anulado registro del ' + tx.date,
        data: tx,
      });
    }
    markAsDeleted(id);
    if (tx) {
      const receivedAmt = tx.amount_received !== undefined ? tx.amount_received : 0;
      const unpaid = Number(((tx.total_to_pay || 0) - receivedAmt).toFixed(2));
      if (unpaid > 0) {
        this.increaseClientDebt(tx.client_name, -unpaid, m);
      }
      if (tx.paid_account_id && !isViaMayor(tx.paid_account_id) && tx.amount_ves > 0) {
        const accounts = this.getAccounts(m);
        const paidAcc = accounts.find((a) => a.id === tx.paid_account_id);
        const totalOut = tx.amount_ves + commissionOutOfAccount(tx, paidAcc?.currency);
        this.updateAccountBalance(tx.paid_account_id, totalOut, m);
      }
      if (
        tx.received_account_id &&
        tx.received_account_id !== 'POR_COBRAR' &&
        !isCobroMayor(tx.received_account_id) &&
        receivedAmt > 0
      ) {
        this.updateAccountBalance(tx.received_account_id, -receivedAmt, m);
      }
    }
    saveToStorage(this.getTransactionsMayorKey(m), all.filter((tx) => tx.id !== id));
    await SupabaseSyncService.deleteTransactionMayor(id, m).catch(() => {});
  },

  // Corrige el cliente de una venta sin anularla. Si quedó fiada, la deuda pasa al cliente nuevo;
  // montos, tasas y cuentas no cambian.
  renameTransactionDetal(id: string, newClientName: string, mode?: AppMode): TransactionDetal | null {
    const m = mode || this.getAppMode();
    const all = this.getTransactionsDetal(m);
    const tx = all.find((t) => t.id === id);
    const upperNew = newClientName.trim().toUpperCase();
    if (!tx || !upperNew) return null;
    if (tx.client_name.trim().toUpperCase() === upperNew) return tx;
    const unpaid = Number(((tx.total_to_pay || 0) - (tx.amount_received || 0)).toFixed(2));
    if (unpaid > 0) {
      this.increaseClientDebt(tx.client_name, -unpaid, m);
      this.increaseClientDebt(upperNew, unpaid, m);
    }
    const client = this.getClients(m).find((c) => c.name.trim().toUpperCase() === upperNew);
    const updated: TransactionDetal = { ...tx, client_name: upperNew, client_id: client?.id };
    saveToStorage(this.getTransactionsDetalKey(m), all.map((t) => (t.id === id ? updated : t)));
    SupabaseSyncService.upsertTransactionDetal(updated, m).catch(() => {});
    AuditService.log({
      mode: m,
      action: 'editar',
      entity: 'venta_detal',
      entityId: id,
      summary: `Venta detal del ${tx.date} pasada de ${tx.client_name} a ${upperNew}`,
      data: updated,
    });
    return updated;
  },

  renameTransactionMayor(id: string, newClientName: string, mode?: AppMode): TransactionMayor | null {
    const m = mode || this.getAppMode();
    const all = this.getTransactionsMayor(m);
    const tx = all.find((t) => t.id === id);
    const upperNew = newClientName.trim().toUpperCase();
    if (!tx || !upperNew) return null;
    if (tx.client_name.trim().toUpperCase() === upperNew) return tx;
    const receivedAmt = tx.amount_received !== undefined ? tx.amount_received : 0;
    const unpaid = Number(((tx.total_to_pay || 0) - receivedAmt).toFixed(2));
    if (unpaid > 0) {
      this.increaseClientDebt(tx.client_name, -unpaid, m);
      this.increaseClientDebt(upperNew, unpaid, m);
    }
    const client = this.getClients(m).find((c) => c.name.trim().toUpperCase() === upperNew);
    const updated: TransactionMayor = { ...tx, client_name: upperNew, client_id: client?.id };
    saveToStorage(this.getTransactionsMayorKey(m), all.map((t) => (t.id === id ? updated : t)));
    SupabaseSyncService.upsertTransactionMayor(updated, m).catch(() => {});
    AuditService.log({
      mode: m,
      action: 'editar',
      entity: 'venta_mayor',
      entityId: id,
      summary: `Venta mayor del ${tx.date} pasada de ${tx.client_name} a ${upperNew}`,
      data: updated,
    });
    return updated;
  },

  // Cambia la cuenta de un registro sin tocar el monto: lo que se aplicó en la cuenta vieja
  // (applied, con su signo) se devuelve y se aplica igual en la nueva. Solo entre cuentas de
  // la misma moneda, para que ningún número cambie.
  moveAccountEffect(oldId: string | undefined, newId: string, applied: number, mode: AppMode): void {
    if (!newId || oldId === newId) return;
    const accounts = this.getAccounts(mode);
    const oldAcc = accounts.find((a) => a.id === oldId);
    const newAcc = accounts.find((a) => a.id === newId);
    if (!newAcc) throw new Error('La cuenta nueva no existe.');
    if (oldAcc && oldAcc.currency !== newAcc.currency) {
      throw new Error(`La cuenta nueva debe ser en ${oldAcc.currency}, igual que la anterior.`);
    }
    if (!applied) return;
    if (oldAcc) this.updateAccountBalance(oldAcc.id, -applied, mode);
    this.updateAccountBalance(newAcc.id, applied, mode);
  },

  editTransactionDetal(
    id: string,
    changes: { client_name?: string; paid_account_id?: string; received_account_id?: string },
    mode?: AppMode
  ): TransactionDetal | null {
    const m = mode || this.getAppMode();
    let tx = this.getTransactionsDetal(m).find((t) => t.id === id);
    if (!tx) return null;
    const paidChanged = !!changes.paid_account_id && changes.paid_account_id !== tx.paid_account_id;
    const recvChanged = !!changes.received_account_id && changes.received_account_id !== tx.received_account_id;
    if (recvChanged && (!tx.received_account_id || tx.received_account_id === 'POR_COBRAR')) {
      throw new Error('Esta venta está Por Cobrar: registra un abono en vez de cambiar la cuenta.');
    }
    if (paidChanged || recvChanged) this.assertDayOpen(tx.date, m, 'cambiar la cuenta de una venta');
    if (paidChanged) {
      const out = tx.usdt_amount > 0 ? tx.usdt_amount + (tx.bank_fee || 0) : 0;
      this.moveAccountEffect(tx.paid_account_id, changes.paid_account_id!, -out, m);
    }
    if (recvChanged) {
      this.moveAccountEffect(tx.received_account_id, changes.received_account_id!, tx.amount_received > 0 ? tx.amount_received : 0, m);
    }
    if (paidChanged || recvChanged) {
      const updated: TransactionDetal = {
        ...tx,
        paid_account_id: paidChanged ? changes.paid_account_id! : tx.paid_account_id,
        received_account_id: recvChanged ? changes.received_account_id! : tx.received_account_id,
      };
      saveToStorage(
        this.getTransactionsDetalKey(m),
        this.getTransactionsDetal(m).map((t) => (t.id === id ? updated : t))
      );
      SupabaseSyncService.upsertTransactionDetal(updated, m).catch(() => {});
      AuditService.log({
        mode: m,
        action: 'editar',
        entity: 'venta_detal',
        entityId: id,
        summary: `Venta detal del ${tx.date}: cuentas cambiadas`,
        data: { antes: { paid: tx.paid_account_id, recv: tx.received_account_id }, despues: { paid: updated.paid_account_id, recv: updated.received_account_id } },
      });
      tx = updated;
    }
    if (changes.client_name) tx = this.renameTransactionDetal(id, changes.client_name, m) || tx;
    return tx;
  },

  editTransactionMayor(
    id: string,
    changes: { client_name?: string; paid_account_id?: string; received_account_id?: string },
    mode?: AppMode,
    closedDayReason?: string
  ): TransactionMayor | null {
    const m = mode || this.getAppMode();
    const motivo = (closedDayReason || '').trim();
    let tx = this.getTransactionsMayor(m).find((t) => t.id === id);
    if (!tx) return null;
    const paidChanged = !!changes.paid_account_id && changes.paid_account_id !== tx.paid_account_id;
    const recvChanged = !!changes.received_account_id && changes.received_account_id !== tx.received_account_id;
    if (recvChanged && (!tx.received_account_id || tx.received_account_id === 'POR_COBRAR')) {
      throw new Error('Esta venta está Por Cobrar: registra un abono en vez de cambiar la cuenta.');
    }
    if ((paidChanged || recvChanged) && isLinkedViaMayor(tx)) {
      throw new Error('Esta venta salió por el Mayor: para cambiar la cuenta de salida, anúlala y regístrala de nuevo.');
    }
    // En un día cerrado solo un ADMIN con motivo puede cambiar las cuentas
    if ((paidChanged || recvChanged) && !(motivo && isActorAdmin())) {
      this.assertDayOpen(tx.date, m, 'cambiar la cuenta de una venta');
    }
    if (paidChanged) {
      const paidAcc = this.getAccounts(m).find((a) => a.id === tx!.paid_account_id);
      const out = tx.amount_ves > 0 ? tx.amount_ves + commissionOutOfAccount(tx, paidAcc?.currency) : 0;
      this.moveAccountEffect(tx.paid_account_id, changes.paid_account_id!, -out, m);
    }
    if (recvChanged) {
      const receivedAmt = tx.amount_received !== undefined ? tx.amount_received : 0;
      this.moveAccountEffect(tx.received_account_id, changes.received_account_id!, receivedAmt > 0 ? receivedAmt : 0, m);
    }
    if (paidChanged || recvChanged) {
      const updated: TransactionMayor = {
        ...tx,
        paid_account_id: paidChanged ? changes.paid_account_id! : tx.paid_account_id,
        received_account_id: recvChanged ? changes.received_account_id! : tx.received_account_id,
      };
      saveToStorage(
        this.getTransactionsMayorKey(m),
        this.getTransactionsMayor(m).map((t) => (t.id === id ? updated : t))
      );
      SupabaseSyncService.upsertTransactionMayor(updated, m).catch(() => {});
      AuditService.log({
        mode: m,
        action: 'editar',
        entity: 'venta_mayor',
        entityId: id,
        summary: `Venta mayor del ${tx.date}: cuentas cambiadas`,
        ...(motivo ? { reason: motivo } : {}),
        data: { antes: { paid: tx.paid_account_id, recv: tx.received_account_id }, despues: { paid: updated.paid_account_id, recv: updated.received_account_id } },
      });
      tx = updated;
    }
    if (changes.client_name) tx = this.renameTransactionMayor(id, changes.client_name, m) || tx;
    return tx;
  },

  // Corregir las tasas de una venta mayor (solo ADMIN).
  // Tasa de venta: recalcula Debe pagar, la ganancia y la deuda del cliente.
  // Tasa de compra: recalcula solo la ganancia (el costo).
  // No mueve cuentas: la plata que salió y la comisión siguen iguales.
  // En un día cerrado hace falta un motivo; los cierres guardados no se tocan.
  changeRatesMayor(
    id: string,
    rates: { sell_price?: number; buy_price?: number },
    reason?: string,
    mode?: AppMode
  ): TransactionMayor | null {
    const m = mode || this.getAppMode();
    if (!isActorAdmin()) throw new Error('Solo un ADMIN puede cambiar las tasas de una venta.');
    const tx = this.getTransactionsMayor(m).find((t) => t.id === id);
    if (tx && isLinkedViaMayor(tx)) {
      throw new Error('Esta venta salió por el Mayor y está enlazada con la otra unidad: para cambiar las tasas, anúlala y regístrala de nuevo.');
    }
    if (!tx) return null;
    const newSell = rates.sell_price !== undefined ? rates.sell_price : tx.sell_price;
    const newBuy = rates.buy_price !== undefined ? rates.buy_price : tx.buy_price;
    if (rates.sell_price !== undefined && !(newSell > 0)) throw new Error('La tasa de venta tiene que ser mayor que 0.');
    if (rates.buy_price !== undefined && !(newBuy > 0)) throw new Error('La tasa de compra tiene que ser mayor que 0.');
    if (newSell === tx.sell_price && newBuy === tx.buy_price) return tx;
    if (!(tx.sell_price > 0) || !(tx.amount_ves > 0)) throw new Error('Esta venta no tiene tasas para corregir.');
    const motivo = (reason || '').trim();
    const locked = this.isDayLocked(tx.date, m);
    if (locked && !motivo) this.assertDayOpen(tx.date, m, 'cambiar las tasas de una venta');

    // Misma cuenta que el formulario de ventas: EUR multiplica, las demás monedas dividen.
    // Sin tasa de compra, el costo es lo mismo que se cobra.
    const conv = (rate: number) => (tx.currency === 'EUR' ? tx.amount_ves * rate : tx.amount_ves / rate);
    const cost = (buy: number, sell: number) => (buy > 0 ? conv(buy) : conv(sell));
    const sellChanged = newSell !== tx.sell_price;
    const diffIncome = conv(newSell) - conv(tx.sell_price);
    const diffCost = cost(newBuy, newSell) - cost(tx.buy_price, tx.sell_price);
    const newTotal = sellChanged ? Number((conv(newSell) + (tx.client_fee || 0)).toFixed(2)) : tx.total_to_pay;
    const received = tx.amount_received !== undefined ? tx.amount_received : 0;
    const unpaidOld = Math.max(0, Number(((tx.total_to_pay || 0) - received).toFixed(2)));
    const unpaidNew = Math.max(0, Number((newTotal - received).toFixed(2)));

    const updated: TransactionMayor = {
      ...tx,
      sell_price: newSell,
      buy_price: newBuy,
      total_to_pay: newTotal,
      profit_usd: Number(((tx.profit_usd || 0) + diffIncome - diffCost).toFixed(4)),
    };
    saveToStorage(
      this.getTransactionsMayorKey(m),
      this.getTransactionsMayor(m).map((t) => (t.id === id ? updated : t))
    );
    const debtDelta = Number((unpaidNew - unpaidOld).toFixed(2));
    if (debtDelta !== 0) this.increaseClientDebt(tx.client_name, debtDelta, m);
    SupabaseSyncService.upsertTransactionMayor(updated, m).catch(() => {});
    const cambios: string[] = [];
    if (sellChanged) cambios.push(`venta ${tx.sell_price} → ${newSell}`);
    if (newBuy !== tx.buy_price) cambios.push(`compra ${tx.buy_price} → ${newBuy}`);
    AuditService.log({
      mode: m,
      action: 'editar',
      entity: 'venta_mayor',
      entityId: id,
      summary:
        `Venta mayor de ${tx.client_name} del ${tx.date}: tasas cambiadas (${cambios.join(', ')})` +
        (locked ? ' (día cerrado; corregido hoy, cierres sin tocar)' : ''),
      ...(motivo ? { reason: motivo } : {}),
      data: {
        antes: { sell_price: tx.sell_price, buy_price: tx.buy_price, total_to_pay: tx.total_to_pay, profit_usd: tx.profit_usd },
        despues: { sell_price: updated.sell_price, buy_price: updated.buy_price, total_to_pay: updated.total_to_pay, profit_usd: updated.profit_usd },
      },
    });
    return updated;
  },

  // Transfers
  getTransfers(mode?: AppMode): BalanceTransfer[] {
    const m = mode || this.getAppMode();
    return getFromStorage<BalanceTransfer[]>(this.getTransfersKey(m), []);
  },

  addTransfer(transfer: Omit<BalanceTransfer, 'id' | 'created_at'>, mode?: AppMode): BalanceTransfer {
    const m = mode || this.getAppMode();
    this.assertDayOpen(transfer.date, m, 'registrar un traspaso');
    const all = this.getTransfers(m);
    const newTransfer: BalanceTransfer = {
      ...transfer,
      id: 'trf-' + Date.now(),
      created_at: new Date().toISOString(),
    };
    unmarkDeleted(newTransfer.id);
    all.unshift(newTransfer);
    saveToStorage(this.getTransfersKey(m), all);

    const totalOut = newTransfer.amount_sent + (newTransfer.commission || 0);
    this.updateAccountBalance(newTransfer.from_account_id, -totalOut, m);
    this.updateAccountBalance(newTransfer.to_account_id, newTransfer.amount_received, m);

    SupabaseSyncService.upsertTransfer(newTransfer, m).catch(() => {});
    AuditService.log({
      mode: m,
      action: 'crear',
      entity: 'traspaso',
      entityId: newTransfer.id,
      summary: `Traspaso de ${newTransfer.amount_sent} (recibido ${newTransfer.amount_received})${newTransfer.concept ? ': ' + newTransfer.concept : ''}`,
      data: newTransfer,
    });
    return newTransfer;
  },

  async deleteTransfer(id: string, mode?: AppMode): Promise<void> {
    const m = mode || this.getAppMode();
    const all = this.getTransfers(m);
    const transfer = all.find((t) => t.id === id);
    if (transfer) {
      this.assertDayOpen(transfer.date, m, 'anular un traspaso');
      AuditService.log({
        mode: m,
        action: 'eliminar',
        entity: 'traspaso',
        entityId: id,
        summary: 'Anulado registro del ' + transfer.date,
        data: transfer,
      });
    }
    markAsDeleted(id);
    if (transfer) {
      const totalOut = transfer.amount_sent + (transfer.commission || 0);
      this.updateAccountBalance(transfer.from_account_id, totalOut, m);
      this.updateAccountBalance(transfer.to_account_id, -transfer.amount_received, m);
    }
    saveToStorage(this.getTransfersKey(m), all.filter((t) => t.id !== id));
    await SupabaseSyncService.deleteTransfer(id, m).catch(() => {});
  },

  // Expenses & Extra Income
  getExpenses(mode?: AppMode): Expense[] {
    const m = mode || this.getAppMode();
    return getFromStorage<Expense[]>(this.getExpensesKey(m), []);
  },

  addExpense(exp: Omit<Expense, 'id' | 'created_at'>, mode?: AppMode): Expense {
    const m = mode || this.getAppMode();
    this.assertDayOpen(exp.date, m, 'registrar un gasto o ingreso');
    const all = this.getExpenses(m);
    const newExp: Expense = {
      ...exp,
      id: 'exp-' + Date.now(),
      created_at: new Date().toISOString(),
    };
    unmarkDeleted(newExp.id);
    all.unshift(newExp);
    saveToStorage(this.getExpensesKey(m), all);

    if (newExp.account_id) {
      if (newExp.type === 'ingreso') {
        this.updateAccountBalance(newExp.account_id, newExp.amount, m);
      } else {
        this.updateAccountBalance(newExp.account_id, -newExp.amount, m);
      }
    }

    SupabaseSyncService.upsertExpense(newExp, m).catch(() => {});
    AuditService.log({
      mode: m,
      action: 'crear',
      entity: 'gasto',
      entityId: newExp.id,
      summary: `${newExp.type === 'ingreso' ? 'Ingreso' : 'Gasto'} ${newExp.amount} ${newExp.currency}: ${newExp.description || newExp.concept}`,
      data: newExp,
    });
    return newExp;
  },

  async deleteExpense(id: string, mode?: AppMode): Promise<void> {
    const m = mode || this.getAppMode();
    const all = this.getExpenses(m);
    const exp = all.find((e) => e.id === id);
    if (exp) {
      this.assertDayOpen(exp.date, m, 'anular un gasto o ingreso');
      AuditService.log({
        mode: m,
        action: 'eliminar',
        entity: 'gasto',
        entityId: id,
        summary: 'Anulado registro del ' + exp.date,
        data: exp,
      });
    }
    markAsDeleted(id);
    if (exp && exp.account_id) {
      if (exp.type === 'ingreso') {
        this.updateAccountBalance(exp.account_id, -exp.amount, m);
      } else {
        this.updateAccountBalance(exp.account_id, exp.amount, m);
      }
    }
    saveToStorage(this.getExpensesKey(m), all.filter((e) => e.id !== id));
    await SupabaseSyncService.deleteExpense(id, m).catch(() => {});
  },

  // Daily Closures
  getClosures(mode?: AppMode): DailyClosure[] {
    const m = mode || this.getAppMode();
    return getFromStorage<DailyClosure[]>(this.getClosuresKey(m), []);
  },

  addClosure(
    closure: Omit<DailyClosure, 'id' | 'closed_at'>,
    accounts?: Account[],
    debtors?: Debtor[],
    mode?: AppMode
  ): DailyClosure {
    const m = mode || this.getAppMode();
    const all = this.getClosures(m);

    let accounts_snapshot = closure.accounts_snapshot;
    if (!accounts_snapshot) {
      const sourceAccounts = accounts || this.getAccounts(m);
      accounts_snapshot = sourceAccounts.map((a) => ({
        account_id: a.id,
        name: a.name,
        bank_name: a.bank_name,
        currency: a.currency,
        responsible: a.responsible,
        balance: Number((a.current_balance || 0).toFixed(2)),
      }));
    }

    let debtors_snapshot = closure.debtors_snapshot;
    if (!debtors_snapshot) {
      const sourceDebtors = debtors || this.getDebtors();
      debtors_snapshot = sourceDebtors
        .filter((d) => (d.current_debt || 0) !== 0)
        .map((d) => ({
          debtor_id: d.id,
          client_name: d.client_name,
          current_debt: Number((d.current_debt || 0).toFixed(2)),
          phone: d.phone,
        }));
    }

    const total_debtors_usd =
      closure.total_debtors_usd !== undefined
        ? closure.total_debtors_usd
        : debtors_snapshot.reduce((sum, d) => sum + (d.current_debt || 0), 0);

    const newClosure: DailyClosure = {
      ...closure,
      id: 'close-' + Date.now(),
      closed_at: new Date().toISOString(),
      accounts_snapshot,
      debtors_snapshot,
      total_debtors_usd: Number(total_debtors_usd.toFixed(2)),
    };
    unmarkDeleted(newClosure.id);
    // Volver a cerrar el mismo día reemplaza el cierre anterior también en Supabase (si no, vuelve duplicado)
    all
      .filter((c) => c.date === closure.date)
      .forEach((old) => {
        markAsDeleted(old.id);
        SupabaseSyncService.deleteClosure(old.id, m).catch(() => {});
      });
    const filtered = all.filter((c) => c.date !== closure.date);
    filtered.unshift(newClosure);
    saveToStorage(this.getClosuresKey(m), filtered);
    AuditService.log({
      mode: m,
      action: 'cierre',
      entity: 'cierre',
      entityId: newClosure.id,
      summary: `Cierre del día ${newClosure.date}: neto ${newClosure.total_net_profit} USD. Desde ahora el día queda bloqueado.`,
      data: { date: newClosure.date, total_net_profit: newClosure.total_net_profit },
    });

    SupabaseSyncService.upsertClosure(newClosure, m).catch(() => {});
    return newClosure;
  },

  // Reabrir un día = borrar su cierre. Solo ADMIN y con motivo; queda en la bitácora.
  async deleteClosure(id: string, mode?: AppMode, reason?: string): Promise<void> {
    const m = mode || this.getAppMode();
    if (!isActorAdmin()) {
      const msg = 'Solo un ADMIN puede reabrir un día cerrado.';
      if (typeof window !== 'undefined') window.alert(msg);
      throw new Error(msg);
    }
    const motivo = (reason || '').trim();
    if (!motivo) throw new Error('Para reabrir un día hace falta un motivo.');
    const all = this.getClosures(m);
    const closure = all.find((c) => c.id === id);
    AuditService.log({
      mode: m,
      action: 'reapertura',
      entity: 'cierre',
      entityId: id,
      summary: `Reabierto el día ${closure?.date || id} (se borró su cierre)`,
      reason: motivo,
      data: closure,
    });
    markAsDeleted(id);
    saveToStorage(
      this.getClosuresKey(m),
      all.filter((c) => c.id !== id)
    );
    await SupabaseSyncService.deleteClosure(id, m).catch(() => {});
  },

  // Reportes del día de la operadora (un reporte por cada vez que se comparte; el último va primero)
  getDailyReportsKey(mode?: AppMode): string {
    const m = mode || this.getAppMode();
    return 'cambiosjk_' + m + '_reportes_diarios_v1';
  },

  getDailyReports(mode?: AppMode): DailyReport[] {
    return getFromStorage<DailyReport[]>(this.getDailyReportsKey(mode), []);
  },

  // Guarda en este equipo y en Supabase. true = Supabase confirmó el guardado.
  async saveDailyReport(report: DailyReport, mode?: AppMode): Promise<boolean> {
    const m = mode || report.mode || this.getAppMode();
    const previos = this.getDailyReports(m);
    const yaExistia = previos.some((r) => r && r.id === report.id);
    const rest = previos.filter((r) => r && r.id !== report.id);
    // Solo los últimos 200 en el navegador; el historial completo queda en Supabase
    saveToStorage(this.getDailyReportsKey(m), [report, ...rest].slice(0, 200));
    const contadas = report.cuadre.length;
    const descuadradas = report.cuadre.filter((l) => !lineaCuadra(l)).length;
    const cuadre =
      contadas === 0
        ? 'sin cuadre de caja'
        : descuadradas === 0
          ? `cuadre OK (${contadas} cuentas)`
          : `${descuadradas} de ${contadas} cuentas con diferencia`;
    AuditService.log({
      mode: m,
      action: 'reporte',
      entity: 'reporte_diario',
      entityId: report.id,
      summary: `${yaExistia ? 'Reporte del día actualizado' : 'Reporte del día'} ${report.date}: neto ${report.ganancia.neta} USD, ${cuadre}.`,
      data: { date: report.date, neta: report.ganancia.neta, cuadra: report.cuadra, cuadre: report.cuadre },
    });
    return SupabaseSyncService.upsertDailyReport(report, m).catch(() => false);
  },

  // Debtors & Accounts Receivable - 100% aislados e independientes por modo
  syncDebtors(mode?: AppMode): Debtor[] {
    const m = mode || this.getAppMode();
    this.migrateOldDataIfNeeded();
    const tombstones = getDebtorTombstones(m);
    const rawDebtors = getFromStorage<Debtor[] | null>(this.getDebtorsKey(m), null);
    const debtors: Debtor[] = (rawDebtors === null ? (m === 'detal' ? [...INITIAL_DEBTORS] : []) : [...rawDebtors].filter(Boolean))
      .filter((d) => !isDebtorSuppressed(tombstones, d));
    const detalTxs = (getFromStorage<TransactionDetal[]>(this.getTransactionsDetalKey(m), []) || []).filter(Boolean);
    const mayorTxs = (getFromStorage<TransactionMayor[]>(this.getTransactionsMayorKey(m), []) || []).filter(Boolean);
    const payments = (getFromStorage<DebtPayment[]>(this.getDebtPaymentsKey(m), []) || []).filter(Boolean);
    // Remesas fiadas (no anuladas): lo que el remitente quedó debiendo, en USD
    const remesasFiadas = this.getRemesas(m)
      .filter((r) => r && r.estado !== 'anulada' && (r.fiado_usd || 0) > 0)
      .map((r) => ({ client_name: r.remitente_name, created_at: r.created_at, date: r.date, fiado_usd: r.fiado_usd || 0 }));
    const lastActivity = lastActivityByName([...detalTxs, ...mayorTxs, ...payments, ...remesasFiadas]);

    const clientStats = new Map<string, { totalBought: number; totalPaidInTx: number }>();

    detalTxs.forEach((t) => {
      if (!t) return;
      const name = (t.client_name || '').trim().toUpperCase();
      if (!name) return;
      const st = clientStats.get(name) || { totalBought: 0, totalPaidInTx: 0 };
      st.totalBought += t.total_to_pay || 0;
      if (t.payment_status === 'PAGADO') {
        st.totalPaidInTx += t.total_to_pay || 0;
      } else if (t.payment_status === 'PARCIAL' && t.amount_received) {
        st.totalPaidInTx += t.amount_received;
      }
      clientStats.set(name, st);
    });

    mayorTxs.forEach((t) => {
      if (!t) return;
      const name = (t.client_name || '').trim().toUpperCase();
      if (!name) return;
      const st = clientStats.get(name) || { totalBought: 0, totalPaidInTx: 0 };
      st.totalBought += t.total_to_pay || 0;
      if (t.payment_status === 'PAGADO') {
        st.totalPaidInTx += t.total_to_pay || 0;
      } else if (t.payment_status === 'PARCIAL' && t.amount_received) {
        st.totalPaidInTx += t.amount_received;
      }
      clientStats.set(name, st);
    });

    remesasFiadas.forEach((r) => {
      const name = (r.client_name || '').trim().toUpperCase();
      if (!name) return;
      const st = clientStats.get(name) || { totalBought: 0, totalPaidInTx: 0 };
      st.totalBought += r.fiado_usd;
      clientStats.set(name, st);
    });

    // Incluir también clientes que tienen abonos registrados
    payments.forEach((p) => {
      if (!p) return;
      const name = (p.client_name || '').trim().toUpperCase();
      if (!name) return;
      if (!clientStats.has(name)) {
        clientStats.set(name, { totalBought: 0, totalPaidInTx: 0 });
      }
    });

    let hasChanges = false;

    // Deuda puesta a mano sin la marca [MANUAL] (anotada antes de que existiera, o por otra vía):
    // mientras el cliente no tenga ventas ni abonos, todo su saldo es de mano. Se marca ahora
    // para que la primera venta o abono la sume en vez de reemplazarla (así se perdió la de CAROLINA).
    const adoptedIds: string[] = [];
    debtors.forEach((d, i) => {
      if (!d || !d.current_debt || getManualDebt(d.notes) !== 0) return;
      const isAuto = Boolean(d.id?.startsWith('deb-auto-') || (d.notes && d.notes.toLowerCase().includes('sincronizado de operaciones')));
      if (isAuto || clientStats.has(normalizeDebtorName(d.client_name))) return;
      // Sin tocar updated_at: el saldo no cambia y no debe ganarle a un borrado hecho en otro equipo
      debtors[i] = { ...d, notes: withManualEntry(d.notes, d.current_debt, d.updated_at || new Date().toISOString()) };
      adoptedIds.push(d.id);
      hasChanges = true;
    });

    clientStats.forEach((st, name) => {
      const clientAbonos = payments
        .filter((p) => p && (p.client_name || '').trim().toUpperCase() === name)
        .reduce((sum, p) => sum + (p.amount || 0), 0);

      const existingIndex = debtors.findIndex(
        (d) => d && (d.client_name || '').trim().toUpperCase() === name
      );

      // Saldo neto: > 0 = Deuda por cobrar (cliente debe); < 0 = Saldo a Favor (crédito del cliente)
      const manualDebt = existingIndex === -1 ? 0 : getManualDebt(debtors[existingIndex].notes);
      const calculatedNetDebt = Number((st.totalBought - st.totalPaidInTx - clientAbonos + manualDebt).toFixed(2));
      const hasActivity = st.totalBought > 0 || clientAbonos > 0;

      if (existingIndex === -1) {
        const autoId = 'deb-auto-' + m + '-' + name.replace(/[^A-Z0-9]/g, '_');
        // Un deudor borrado a mano no se recrea a partir de ventas o abonos anteriores al borrado
        const suppressed = isDebtorSuppressed(
          tombstones,
          { id: autoId, client_name: name },
          lastActivity.get(name) ?? null
        );
        if (calculatedNetDebt !== 0 && !suppressed) {
          debtors.unshift({
            id: autoId,
            client_name: name,
            current_debt: calculatedNetDebt,
            notes: calculatedNetDebt > 0
              ? 'Sincronizado de operaciones por cobrar (' + m.toUpperCase() + ')'
              : 'Abono a favor registrado (' + m.toUpperCase() + ')',
            updated_at: new Date().toISOString(),
          });
          hasChanges = true;
        }
      } else if (hasActivity && debtors[existingIndex].current_debt !== calculatedNetDebt) {
        debtors[existingIndex].current_debt = calculatedNetDebt;
        debtors[existingIndex].updated_at = new Date().toISOString();
        hasChanges = true;
      }
    });

    // Limpiar deudores automáticos huérfanos cuyas transacciones u operaciones fueron borradas/reseteadas
    const orphanedIds: string[] = [];
    const filteredDebtors = debtors.filter((d) => {
      if (!d) return false;
      const isAuto = getManualDebt(d.notes) === 0 && Boolean(d.id?.startsWith('deb-auto-') || (d.notes && d.notes.toLowerCase().includes('sincronizado de operaciones')));
      if (isAuto) {
        const name = (d.client_name || '').trim().toUpperCase();
        const hasActiveTx = clientStats.has(name) && ((clientStats.get(name)?.totalBought || 0) > 0 || (clientStats.get(name)?.totalPaidInTx || 0) > 0);
        const hasPayment = payments.some((p) => p && (p.client_name || '').trim().toUpperCase() === name);
        if (!hasActiveTx && !hasPayment) {
          orphanedIds.push(d.id);
          hasChanges = true;
          return false;
        }
      }
      return true;
    });

    // Deduplicar para garantizar un solo registro por cliente
    const uniqueMap = new Map<string, Debtor>();
    filteredDebtors.forEach((d) => {
      const key = (d.client_name || '').trim().toUpperCase();
      const kept = uniqueMap.get(key);
      if (!kept) {
        uniqueMap.set(key, d);
      } else {
        hasChanges = true;
        // Un duplicado con el mismo id que el conservado no se borra (borraría a ambos)
        if (d.id !== kept.id) orphanedIds.push(d.id);
      }
    });

    if (orphanedIds.length > 0) {
      // Limpieza automática: lápida solo por id, no por nombre, para no bloquear al cliente
      orphanedIds.forEach((id) => {
        recordDebtorDeletion(m, id);
        queueDebtorRemote({ op: 'delete', mode: m, id });
      });
      flushDebtorOutbox().catch(() => {});
    }

    debtors.length = 0;
    debtors.push(...Array.from(uniqueMap.values()));

    if (hasChanges || !rawDebtors || rawDebtors.length === 0) {
      saveToStorage(this.getDebtorsKey(m), debtors);
    }

    if (adoptedIds.length > 0) {
      debtors
        .filter((d) => adoptedIds.includes(d.id))
        .forEach((d) => queueDebtorRemote({ op: 'upsert', mode: m, id: d.id, debtor: d }));
      flushDebtorOutbox().catch(() => {});
    }

    // Sincronizar automáticamente hacia el módulo de Clientes
    try {
      const currentClients = this.getClients(m);
      // Los clientes borrados a mano no se vuelven a crear desde Deudores
      const clientNameSet = new Set([
        ...currentClients.map((c) => (c.name || '').trim().toUpperCase()),
        ...this.getClientTombs(m).map((t) => normClientName(t.name)),
      ]);
      let clientsChanged = false;
      debtors.forEach((d) => {
        const norm = (d.client_name || '').trim().toUpperCase();
        if (norm && !clientNameSet.has(norm)) {
          clientNameSet.add(norm);
          const newClient: Client = {
            id: 'cli-deb-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
            name: d.client_name.trim(),
            phone: isPhoneJustName(d.phone, d.client_name) ? '' : d.phone || '',
            current_debt: d.current_debt || 0,
            created_at: new Date().toISOString(),
          };
          currentClients.push(newClient);
          clientsChanged = true;
          SupabaseSyncService.upsertClient(newClient, m).catch(() => {});
        }
      });
      if (clientsChanged) {
        this.saveClients(currentClients, m);
      }
    } catch {}

    return debtors.map((d) => ({
      ...d,
      phone: isPhoneJustName(d.phone, d.client_name) ? undefined : d.phone,
      notes: d.notes ? d.notes.replace(/\bdetal\b/gi, '').replace(/\s+/g, ' ').trim() : d.notes,
    })).sort((a, b) =>
      (a.client_name || '').localeCompare(b.client_name || '', 'es', { sensitivity: 'base' })
    );
  },

  getDebtors(mode?: AppMode): Debtor[] {
    const m = mode || this.getAppMode();
    return this.syncDebtors(m);
  },

  saveDebtors(debtors: Debtor[], mode?: AppMode): void {
    const m = mode || this.getAppMode();
    const sorted = [...debtors].sort((a, b) =>
      (a.client_name || '').localeCompare(b.client_name || '', 'es', { sensitivity: 'base' })
    );
    saveToStorage(this.getDebtorsKey(m), sorted);
  },

  updateDebtorDebt(debtorId: string, delta: number, mode?: AppMode): void {
    const m = mode || this.getAppMode();
    const debtors = this.getDebtors(m);
    let updatedDebtor: Debtor | null = null;
    const updated = debtors.map((d) => {
      if (d.id === debtorId) {
        updatedDebtor = {
          ...d,
          current_debt: Number((d.current_debt + delta).toFixed(2)),
          updated_at: new Date().toISOString(),
        };
        return updatedDebtor;
      }
      return d;
    });
    this.saveDebtors(updated, m);
    if (updatedDebtor) {
      queueDebtorRemote({ op: 'upsert', mode: m, id: debtorId, debtor: updatedDebtor });
      flushDebtorOutbox().catch(() => {});
    }
  },

  increaseClientDebt(clientName: string, amount: number, mode?: AppMode): void {
    const m = mode || this.getAppMode();
    const upperName = clientName.trim().toUpperCase();
    const debtors = this.getDebtors(m);
    const existing = debtors.find((d) => d.client_name.trim().toUpperCase() === upperName);
    if (existing) {
      this.updateDebtorDebt(existing.id, amount, m);
    } else {
      this.addDebtor(
        {
          client_name: upperName,
          current_debt: Number(amount.toFixed(2)),
          notes: 'Generado automáticamente por venta a crédito (' + m.toUpperCase() + ')',
        },
        m
      );
    }
  },

  addDebtor(debtor: Omit<Debtor, 'id' | 'updated_at'>, mode?: AppMode): Debtor {
    const m = mode || this.getAppMode();
    const all = this.getDebtors(m);
    const upperName = (debtor.client_name || '').trim().toUpperCase();

    // PREVENCIÓN DE DUPLICADOS: Si el deudor ya existe, actualizar su deuda y datos
    const existingDebtor = all.find((d) => (d.client_name || '').trim().toUpperCase() === upperName);
    if (existingDebtor) {
      unmarkDeleted(existingDebtor.id);
      const newDebt = Number(((existingDebtor.current_debt || 0) + (debtor.current_debt || 0)).toFixed(2));
      const updated: Debtor = {
        ...existingDebtor,
        current_debt: newDebt,
        phone: debtor.phone || existingDebtor.phone,
        notes: debtor.notes || existingDebtor.notes,
        updated_at: new Date().toISOString(),
      };
      const updatedList = all.map((d) => (d.id === existingDebtor.id ? updated : d));
      this.saveDebtors(updatedList, m);
      queueDebtorRemote({ op: 'upsert', mode: m, id: updated.id, debtor: updated });
      flushDebtorOutbox().catch(() => {});

      // Sincronizar en Clientes
      try {
        const clients = this.getClients(m);
        const existingClient = clients.find((c) => (c.name || '').trim().toUpperCase() === upperName);
        if (existingClient) {
          const updates: Partial<Client> = {};
          if (updated.phone && !existingClient.phone) updates.phone = updated.phone;
          updates.current_debt = updated.current_debt;
          this.updateClient(existingClient.id, updates, m);
        }
      } catch {}

      return updated;
    }

    const newDebtor: Debtor = {
      ...debtor,
      client_name: upperName,
      id: 'deb-' + Date.now(),
      updated_at: new Date().toISOString(),
    };
    unmarkDeleted(newDebtor.id);
    all.unshift(newDebtor);
    this.saveDebtors(all, m);
    queueDebtorRemote({ op: 'upsert', mode: m, id: newDebtor.id, debtor: newDebtor });
    flushDebtorOutbox().catch(() => {});

    // AUTOMÁTICO: Asegurar que el deudor también se registre o actualice en Clientes
    try {
      const upperName = (debtor.client_name || '').trim().toUpperCase();
      if (upperName) {
        const clients = this.getClients(m);
        const existingClient = clients.find((c) => (c.name || '').trim().toUpperCase() === upperName);
        if (!existingClient) {
          this.addClient({
            name: debtor.client_name.trim(),
            phone: debtor.phone || '',
            current_debt: debtor.current_debt || 0,
            notes: debtor.notes || '',
          }, m);
        } else {
          const updates: Partial<Client> = {};
          if (debtor.phone && !existingClient.phone) updates.phone = debtor.phone;
          if (debtor.current_debt !== undefined && debtor.current_debt !== existingClient.current_debt) {
            updates.current_debt = debtor.current_debt;
          }
          if (Object.keys(updates).length > 0) {
            this.updateClient(existingClient.id, updates, m);
          }
        }
      }
    } catch {}

    return newDebtor;
  },

  // Deudores cuya deuda anotada a mano pudo borrar el recálculo (ver findLostDebts).
  async findLostDebts(mode?: AppMode): Promise<LostDebtCandidate[]> {
    const m = mode || this.getAppMode();
    const detalTxs = (getFromStorage<TransactionDetal[]>(this.getTransactionsDetalKey(m), []) || []).filter(Boolean);
    const mayorTxs = (getFromStorage<TransactionMayor[]>(this.getTransactionsMayorKey(m), []) || []).filter(Boolean);
    const payments = (getFromStorage<DebtPayment[]>(this.getDebtPaymentsKey(m), []) || []).filter(Boolean);
    const remesasFiadas = this.getRemesas(m)
      .filter((r) => r && r.estado !== 'anulada' && (r.fiado_usd || 0) > 0)
      .map((r) => ({ client_name: r.remitente_name, created_at: r.created_at, date: r.date }));
    // Para cada cliente, el día de su primera operación (el más temprano entre fecha y registro)
    const firstActivityDay = new Map<string, string>();
    [...detalTxs, ...mayorTxs, ...payments, ...remesasFiadas].forEach((r) => {
      const name = normalizeDebtorName(r?.client_name);
      if (!name) return;
      const days = [(r.date || '').slice(0, 10), localDateOf(r.created_at)].filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x));
      days.forEach((day) => {
        const prev = firstActivityDay.get(name);
        if (!prev || day < prev) firstActivityDay.set(name, day);
      });
    });
    const remoteDebtors = await SupabaseSyncService.fetchDebtors(m).catch(() => null);
    return findLostDebts({
      debtors: this.getDebtors(m),
      closures: this.getClosures(m),
      remoteDebtors,
      firstActivityDay,
    });
  },

  // Deuda anotada a mano desde Deudores. Queda guardada aparte ([MANUAL:x] en notas) para que
  // el recálculo desde ventas y abonos la sume en vez de borrarla.
  addManualDebt(
    data: { client_name: string; amount: number; phone?: string; notes?: string },
    mode?: AppMode
  ): Debtor {
    const m = mode || this.getAppMode();
    const upperName = (data.client_name || '').trim().toUpperCase();
    const existing = this.getDebtors(m).find((d) => (d.client_name || '').trim().toUpperCase() === upperName);
    const result = this.addDebtor(
      {
        client_name: upperName,
        current_debt: data.amount,
        phone: data.phone,
        notes: withManualEntry(existing?.notes, data.amount, new Date().toISOString(), data.notes) || undefined,
      },
      m
    );
    AuditService.log({
      mode: m,
      action: 'crear',
      entity: 'deudor',
      entityId: result.id,
      summary: `Deuda anotada a mano a ${upperName}: ${data.amount} USD`,
      data: { client_name: upperName, amount: data.amount },
    });
    return result;
  },

  // Debt Payments (Abonos de Deudores) - 100% aislados por modo
  getDebtPayments(mode?: AppMode): DebtPayment[] {
    const m = mode || this.getAppMode();
    this.migrateOldDataIfNeeded();
    return getFromStorage<DebtPayment[]>(this.getDebtPaymentsKey(m), []);
  },

  addDebtPayment(payment: Omit<DebtPayment, 'id' | 'created_at'>, mode?: AppMode, opts?: { id?: string }): DebtPayment {
    const m = mode || this.getAppMode();
    this.assertDayOpen(payment.date, m, 'registrar un abono');
    const all = this.getDebtPayments(m);
    const newPayment: DebtPayment = {
      ...payment,
      id: opts?.id || 'debtpay-' + Date.now(),
      created_at: new Date().toISOString(),
    };
    unmarkDeleted(newPayment.id);
    all.unshift(newPayment);
    saveToStorage(this.getDebtPaymentsKey(m), all);

    const upperName = newPayment.client_name.trim().toUpperCase();
    const debtors = this.getDebtors(m);
    const existing = debtors.find(
      (d) => d.id === newPayment.debtor_id || d.client_name.trim().toUpperCase() === upperName
    );
    if (existing) {
      this.updateDebtorDebt(existing.id, -newPayment.amount, m);
    } else {
      this.addDebtor(
        {
          client_name: upperName,
          current_debt: -newPayment.amount,
          notes: 'Creado por abono a deuda (' + m.toUpperCase() + ')',
        },
        m
      );
    }

    const amountToCredit =
      newPayment.amount_currency && newPayment.amount_currency > 0
        ? newPayment.amount_currency
        : newPayment.amount;

    if (newPayment.account_id && !isCobroMayor(newPayment.account_id) && amountToCredit > 0) {
      this.updateAccountBalance(newPayment.account_id, amountToCredit, m);
    }

    pushDebtPayment(newPayment, m);
    AuditService.log({
      mode: m,
      action: 'crear',
      entity: 'abono_cliente',
      entityId: newPayment.id,
      summary: `Abono de ${newPayment.client_name}: ${newPayment.amount} USD`,
      data: newPayment,
    });
    return newPayment;
  },

  // Corrige el cliente de un abono sin anularlo: la deuda vuelve al cliente anterior y se
  // descuenta al nuevo. Monto, cuenta y fecha quedan igual, así que no toca saldos de cuentas.
  renameDebtPayment(id: string, newClientName: string, mode?: AppMode): DebtPayment | null {
    const m = mode || this.getAppMode();
    const upperNew = newClientName.trim().toUpperCase();
    const all = this.getDebtPayments(m);
    const pay = all.find((p) => p.id === id);
    if (!pay || !upperNew) return null;
    const upperOld = pay.client_name.trim().toUpperCase();
    if (upperOld === upperNew) return pay;

    const debtors = this.getDebtors(m);
    const oldDebtor = debtors.find(
      (d) => d.id === pay.debtor_id || d.client_name.trim().toUpperCase() === upperOld
    );
    if (oldDebtor) this.updateDebtorDebt(oldDebtor.id, pay.amount, m);

    let newDebtor = this.getDebtors(m).find((d) => d.client_name.trim().toUpperCase() === upperNew);
    if (newDebtor) {
      this.updateDebtorDebt(newDebtor.id, -pay.amount, m);
    } else {
      newDebtor = this.addDebtor(
        {
          client_name: upperNew,
          current_debt: -pay.amount,
          notes: 'Creado por abono a deuda (' + m.toUpperCase() + ')',
        },
        m
      );
    }

    const updated: DebtPayment = { ...pay, client_name: upperNew, debtor_id: newDebtor.id };
    saveToStorage(
      this.getDebtPaymentsKey(m),
      all.map((p) => (p.id === id ? updated : p))
    );
    pushDebtPayment(updated, m);
    AuditService.log({
      mode: m,
      action: 'editar',
      entity: 'abono_cliente',
      entityId: id,
      summary: `Abono de ${pay.amount} USD pasado de ${pay.client_name} a ${upperNew}`,
      data: updated,
    });
    return updated;
  },

  // Pasa un depósito sin identificar (abono de INCÓGNITO) a su cliente real. Se puede aunque el día
  // del depósito esté cerrado: no mueve cuentas (la plata ya entró ese día), solo cambia de quién es
  // el saldo a favor. Solo ADMIN; queda en la nota del abono y en la bitácora.
  assignIncognitoPayment(id: string, clientName: string, mode?: AppMode): DebtPayment {
    const m = mode || this.getAppMode();
    if (!isActorAdmin()) throw new Error('Solo un ADMIN puede asignar un depósito sin identificar.');
    const target = (clientName || '').trim().toUpperCase();
    if (!target) throw new Error('Escribe el nombre del cliente.');
    if (isIncognito(target)) throw new Error('Elige el cliente real, no INCÓGNITO.');
    const pay = this.getDebtPayments(m).find((p) => p.id === id);
    if (!pay) throw new Error('No se encontró el depósito.');
    if (!isIncognito(pay.client_name)) throw new Error('Este abono ya tiene cliente.');
    const renamed = this.renameDebtPayment(id, target, m);
    if (!renamed) throw new Error('No se pudo asignar el depósito.');
    const today = localDateStr();
    const marca = `Depósito sin identificar del ${pay.date}, asignado el ${today}${
      getActor()?.email ? ' por ' + getActor()?.email : ''
    }`;
    const updated: DebtPayment = { ...renamed, notes: renamed.notes ? `${renamed.notes} · ${marca}` : marca };
    saveToStorage(
      this.getDebtPaymentsKey(m),
      this.getDebtPayments(m).map((p) => (p.id === id ? updated : p))
    );
    pushDebtPayment(updated, m);
    AuditService.log({
      mode: m,
      action: 'editar',
      entity: 'abono_cliente',
      entityId: id,
      summary: `Depósito INCÓGNITO de ${pay.amount} USD (${pay.date}) asignado a ${target}`,
      data: { antes: pay.client_name, despues: target, fecha_deposito: pay.date },
    });
    return updated;
  },

  editDebtPayment(
    id: string,
    changes: { client_name?: string; account_id?: string },
    mode?: AppMode
  ): DebtPayment | null {
    const m = mode || this.getAppMode();
    let pay = this.getDebtPayments(m).find((p) => p.id === id);
    if (!pay) return null;
    if (changes.account_id && changes.account_id !== pay.account_id) {
      this.assertDayOpen(pay.date, m, 'cambiar la cuenta de un abono');
      const credited = pay.amount_currency && pay.amount_currency > 0 ? pay.amount_currency : pay.amount;
      this.moveAccountEffect(pay.account_id, changes.account_id, credited > 0 ? credited : 0, m);
      const updated: DebtPayment = { ...pay, account_id: changes.account_id };
      saveToStorage(
        this.getDebtPaymentsKey(m),
        this.getDebtPayments(m).map((p) => (p.id === id ? updated : p))
      );
      pushDebtPayment(updated, m);
      AuditService.log({
        mode: m,
        action: 'editar',
        entity: 'abono_cliente',
        entityId: id,
        summary: `Abono de ${pay.client_name}: cuenta cambiada`,
        data: { antes: pay.account_id, despues: changes.account_id },
      });
      pay = updated;
    }
    if (changes.client_name) pay = this.renameDebtPayment(id, changes.client_name, m) || pay;
    return pay;
  },

  // Anular un abono. En un día cerrado solo un ADMIN puede hacerlo y con motivo (closedDayReason):
  // el saldo de la cuenta y la deuda del cliente se corrigen hoy y los cierres guardados no se tocan.
  async deleteDebtPayment(
    id: string,
    mode?: AppMode,
    closedDayReason?: string,
    opts?: { fromLinked?: boolean }
  ): Promise<void> {
    const m = mode || this.getAppMode();
    const all = this.getDebtPayments(m);
    const pay = all.find((p) => p.id === id);
    // Abono del Mayor creado desde Detal: se anula desde su origen para que los dos lados queden iguales
    const linkedSupplierPay = m === 'mayor' && pay && !opts?.fromLinked ? supplierPaymentIdFromDebtPayment(id) : null;
    if (linkedSupplierPay && this.getSupplierPayments('detal').some((p) => p.id === linkedSupplierPay)) {
      const detalTxId = detalTxIdFromSupplierPayment(linkedSupplierPay);
      const detalAbonoId = debtPaymentIdFromSupplierPayment(linkedSupplierPay);
      if (detalAbonoId && this.getDebtPayments('detal').some((p) => p.id === detalAbonoId)) {
        await this.deleteDebtPayment(detalAbonoId, 'detal', closedDayReason);
      } else if (detalTxId && this.getTransactionsMayor('detal').some((t) => t.id === detalTxId)) {
        await this.deleteTransactionMayor(detalTxId, 'detal');
      } else {
        await this.deleteSupplierPayment(linkedSupplierPay, 'detal', { fromLinked: true });
      }
      return;
    }
    if (pay) {
      const motivo = (closedDayReason || '').trim();
      const locked = this.isDayLocked(pay.date, m);
      if (locked && !(motivo && isActorAdmin())) {
        this.assertDayOpen(pay.date, m, 'anular un abono');
      }
      AuditService.log({
        mode: m,
        action: 'eliminar',
        entity: 'abono_cliente',
        entityId: id,
        summary: locked
          ? `Anulado abono de ${pay.client_name} del ${pay.date} (día cerrado; corregido hoy, cierres sin tocar)`
          : 'Anulado registro del ' + pay.date,
        ...(locked ? { reason: motivo } : {}),
        data: pay,
      });
    }
    markAsDeleted(id);
    if (pay) {
      const upperName = pay.client_name.trim().toUpperCase();
      const debtors = this.getDebtors(m);
      const existing = debtors.find(
        (d) => d.id === pay.debtor_id || d.client_name.trim().toUpperCase() === upperName
      );
      if (existing) {
        this.updateDebtorDebt(existing.id, pay.amount, m);
      }

      const amountToRevert =
        pay.amount_currency && pay.amount_currency > 0
          ? pay.amount_currency
          : pay.amount;

      if (pay.account_id && !isCobroMayor(pay.account_id) && amountToRevert > 0) {
        this.updateAccountBalance(pay.account_id, -amountToRevert, m);
      }
    }
    saveToStorage(this.getDebtPaymentsKey(m), all.filter((p) => p.id !== id));
    await SupabaseSyncService.deleteDebtPayment(id, m).catch(() => {});
    // Abono "Cobrado en el Mayor": se anulan también el abono al proveedor y el del Mayor
    if (pay && m === 'detal' && isCobroMayor(pay.account_id)) {
      const linkedId = supplierPaymentIdForAbono(id);
      if (this.getSupplierPayments('detal').some((p) => p.id === linkedId)) {
        await this.deleteSupplierPayment(linkedId, 'detal', { fromLinked: true });
      }
    }
  },

  async deleteDebtor(id: string, mode?: AppMode, clientName?: string): Promise<void> {
    const m = mode || this.getAppMode();
    const rawDebtors = getFromStorage<Debtor[]>(this.getDebtorsKey(m), []);
    let latestUpdate = 0;
    const filtered = rawDebtors.filter((d) => {
      if (!d) return false;
      const matches =
        (id && d.id === id) ||
        (clientName && (d.client_name || '').trim().toUpperCase() === clientName.trim().toUpperCase());
      if (matches) {
        latestUpdate = Math.max(latestUpdate, (d.updated_at ? new Date(d.updated_at).getTime() : 0) || 0);
        return false;
      }
      return true;
    });
    recordDebtorDeletion(m, id, clientName, latestUpdate + 1);
    saveToStorage(this.getDebtorsKey(m), filtered);
    // Si Supabase falla, el borrado queda en cola y se reintenta en cada sincronización
    queueDebtorRemote({ op: 'delete', mode: m, id, name: clientName ? normalizeDebtorName(clientName) : undefined });
    await flushDebtorOutbox().catch(() => {});
  },

  resetToDefaults(): void {
    if (typeof window === 'undefined') return;
    saveToStorage(this.getAccountsKey('detal'), INITIAL_ACCOUNTS_DETAL);
    saveToStorage(this.getAccountsKey('mayor'), INITIAL_ACCOUNTS_MAYOR);
    saveToStorage(this.getClientsKey('detal'), INITIAL_CLIENTS_DETAL);
    saveToStorage(this.getClientsKey('mayor'), INITIAL_CLIENTS_MAYOR);
    saveToStorage(this.getSuppliersKey('detal'), INITIAL_SUPPLIERS_DETAL);
    saveToStorage(this.getSuppliersKey('mayor'), INITIAL_SUPPLIERS_MAYOR);
    saveToStorage(this.getDebtorsKey('detal'), INITIAL_DEBTORS);
    saveToStorage(this.getDebtorsKey('mayor'), []);
    saveToStorage(this.getDebtPaymentsKey('detal'), []);
    saveToStorage(this.getDebtPaymentsKey('mayor'), []);
    saveToStorage(this.getTransactionsDetalKey('detal'), []);
    saveToStorage(this.getTransactionsDetalKey('mayor'), []);
    saveToStorage(this.getTransactionsMayorKey('detal'), []);
    saveToStorage(this.getTransactionsMayorKey('mayor'), []);
    saveToStorage(this.getTransfersKey('detal'), []);
    saveToStorage(this.getTransfersKey('mayor'), []);
    saveToStorage(this.getExpensesKey('detal'), []);
    saveToStorage(this.getExpensesKey('mayor'), []);
    saveToStorage(this.getClosuresKey('detal'), []);
    saveToStorage(this.getClosuresKey('mayor'), []);
    saveToStorage(this.getDailyReportsKey('detal'), []);
    saveToStorage(this.getDailyReportsKey('mayor'), []);
    saveToStorage(this.getSupplierPurchasesKey('detal'), []);
    saveToStorage(this.getSupplierPurchasesKey('mayor'), []);
    saveToStorage(this.getSupplierPaymentsKey('detal'), []);
    saveToStorage(this.getSupplierPaymentsKey('mayor'), []);
  },

  // Employees (Personal y Colaboradores)
  getEmployees(mode?: AppMode): Employee[] {
    const m = mode || this.getAppMode();
    return getFromStorage<Employee[]>(this.getEmployeesKey(m), []);
  },

  saveEmployees(employees: Employee[], mode?: AppMode): void {
    const m = mode || this.getAppMode();
    saveToStorage(this.getEmployeesKey(m), employees);
  },

  addEmployee(employee: Omit<Employee, 'id' | 'created_at'>, mode?: AppMode): Employee {
    const m = mode || this.getAppMode();
    const all = this.getEmployees(m);
    const newEmp: Employee = {
      ...employee,
      id: 'emp-' + Date.now(),
      created_at: new Date().toISOString(),
    };
    unmarkDeleted(newEmp.id);
    all.unshift(newEmp);
    this.saveEmployees(all, m);
    SupabaseSyncService.upsertEmployee(newEmp, m).catch(() => {});
    return newEmp;
  },

  updateEmployee(id: string, updates: Partial<Employee>, mode?: AppMode): void {
    const m = mode || this.getAppMode();
    const all = this.getEmployees(m);
    let updatedEmp: Employee | null = null;
    const updated = all.map((e) => {
      if (e.id === id) {
        updatedEmp = { ...e, ...updates };
        return updatedEmp;
      }
      return e;
    });
    this.saveEmployees(updated, m);
    if (updatedEmp) {
      SupabaseSyncService.upsertEmployee(updatedEmp, m).catch(() => {});
    }
  },

  async deleteEmployee(id: string, mode?: AppMode): Promise<void> {
    markAsDeleted(id);
    const m = mode || this.getAppMode();
    const all = this.getEmployees(m);
    this.saveEmployees(all.filter((e) => e.id !== id), m);
    await SupabaseSyncService.deleteEmployee(id, m).catch(() => {});
  },

  // Payroll Payments (Pagos de Sueldos y Salarios)
  getPayrollPayments(mode?: AppMode): PayrollPayment[] {
    const m = mode || this.getAppMode();
    return getFromStorage<PayrollPayment[]>(this.getPayrollPaymentsKey(m), []);
  },

  addPayrollPayment(payment: Omit<PayrollPayment, 'id' | 'created_at'>, mode?: AppMode): PayrollPayment {
    const m = mode || this.getAppMode();
    const all = this.getPayrollPayments(m);

    // Registrar egreso contable automático para que cuadre con saldo de banco/wallet y Cierre Diario
    const exp = this.addExpense({
      date: payment.date,
      type: 'egreso',
      description: `[NÓMINA] ${payment.employee_name} (${payment.period})${payment.reference ? ' - Ref: ' + payment.reference : ''}`,
      amount: payment.amount_currency,
      currency: payment.currency,
      concept: 'NÓMINA',
      account_id: payment.account_id,
      amount_usd: payment.amount_usd,
    }, m);

    const newPay: PayrollPayment = {
      ...payment,
      id: 'pay-' + Date.now(),
      expense_id: exp.id,
      created_at: new Date().toISOString(),
    };
    unmarkDeleted(newPay.id);
    all.unshift(newPay);
    saveToStorage(this.getPayrollPaymentsKey(m), all);
    SupabaseSyncService.upsertPayrollPayment(newPay, m).catch(() => {});

    return newPay;
  },

  async deletePayrollPayment(id: string, mode?: AppMode): Promise<void> {
    const m = mode || this.getAppMode();
    const all = this.getPayrollPayments(m);
    const pay = all.find((p) => p.id === id);
    if (pay) this.assertDayOpen(pay.date, m, 'anular un pago de nómina');
    markAsDeleted(id);
    if (pay) {
      // Revertir en gastos y reintegrar dinero a la cuenta pagadora
      if (pay.expense_id) {
        await this.deleteExpense(pay.expense_id, m);
      } else {
        const allExpenses = this.getExpenses(m);
        const linkedExp = allExpenses.find((e) =>
          e.concept === 'NÓMINA' &&
          e.date === pay.date &&
          e.amount === pay.amount_currency &&
          e.description.includes(pay.employee_name)
        );
        if (linkedExp) {
          await this.deleteExpense(linkedExp.id, m);
        } else if (pay.account_id && pay.amount_currency > 0) {
          this.updateAccountBalance(pay.account_id, pay.amount_currency, m);
        }
      }
    }
    saveToStorage(this.getPayrollPaymentsKey(m), all.filter((p) => p.id !== id));
    await SupabaseSyncService.deletePayrollPayment(id, m).catch(() => {});
  },

  // Gastos fijos mensuales (alquiler de cuentas, costos bancarios…)
  getAllGastosFijos(mode?: AppMode): GastoFijo[] {
    const m = mode || this.getAppMode();
    return getFromStorage<GastoFijo[]>(this.getGastosFijosKey(m), []);
  },

  getGastosFijos(mode?: AppMode): GastoFijo[] {
    return this.getAllGastosFijos(mode).filter((f) => f && !f.deleted);
  },

  saveGastoFijo(
    data: Omit<GastoFijo, 'id' | 'created_at' | 'updated_at'> & { id?: string },
    mode?: AppMode
  ): GastoFijo {
    const m = mode || this.getAppMode();
    const all = this.getAllGastosFijos(m);
    const now = new Date().toISOString();
    const prev = data.id ? all.find((f) => f.id === data.id) : undefined;
    const fijo: GastoFijo = {
      ...prev,
      ...data,
      id: prev?.id || 'fijo-' + Date.now(),
      created_at: prev?.created_at || now,
      updated_at: now,
    };
    saveToStorage(this.getGastosFijosKey(m), [fijo, ...all.filter((f) => f.id !== fijo.id)]);
    SupabaseSyncService.upsertGastoFijo(fijo, m).catch(() => {});
    AuditService.log({
      mode: m,
      action: prev ? 'editar' : 'crear',
      entity: 'gasto_fijo',
      entityId: fijo.id,
      summary: `Gasto fijo ${fijo.name} ${prev ? 'actualizado' : 'creado'}: ${fijo.currency} ${fijo.amount} el día ${fijo.day_of_month}`,
    });
    return fijo;
  },

  // Se marca como borrado (y no se quita) para que el borrado llegue a los demás equipos.
  // Los pagos ya hechos se quedan en el historial.
  deleteGastoFijo(id: string, mode?: AppMode): void {
    const m = mode || this.getAppMode();
    const all = this.getAllGastosFijos(m);
    const cur = all.find((f) => f.id === id);
    if (!cur) return;
    const borrado: GastoFijo = { ...cur, deleted: true, is_active: false, updated_at: new Date().toISOString() };
    saveToStorage(this.getGastosFijosKey(m), all.map((f) => (f.id === id ? borrado : f)));
    SupabaseSyncService.upsertGastoFijo(borrado, m).catch(() => {});
    AuditService.log({
      mode: m,
      action: 'eliminar',
      entity: 'gasto_fijo',
      entityId: id,
      summary: `Gasto fijo ${cur.name} eliminado (los pagos anteriores se conservan)`,
    });
  },

  // ── Préstamos, créditos de carro, préstamos bancarios y tarjetas de crédito ──
  // Incluye los borrados (deleted: true) para que el borrado llegue a los demás equipos.
  getAllPrestamos(mode?: AppMode): Prestamo[] {
    const m = mode || this.getAppMode();
    return getFromStorage<Prestamo[]>(this.getPrestamosKey(m), []).filter(Boolean);
  },

  getPrestamos(mode?: AppMode): Prestamo[] {
    return this.getAllPrestamos(mode).filter((p) => !p.deleted);
  },

  guardarPrestamoInterno(p: Prestamo, m: AppMode): Prestamo {
    const all = this.getAllPrestamos(m);
    saveToStorage(this.getPrestamosKey(m), [p, ...all.filter((x) => x.id !== p.id)]);
    SupabaseSyncService.upsertPrestamo(p, m).catch(() => {});
    return p;
  },

  // Crea o edita los datos del crédito (no toca sus movimientos)
  savePrestamo(
    data: Omit<Prestamo, 'id' | 'created_at' | 'updated_at' | 'movimientos'> & { id?: string },
    mode?: AppMode
  ): Prestamo {
    const m = mode || this.getAppMode();
    const now = new Date().toISOString();
    const prev = data.id ? this.getAllPrestamos(m).find((p) => p.id === data.id) : undefined;
    const prestamo: Prestamo = {
      ...prev,
      ...data,
      movimientos: prev?.movimientos || [],
      id: prev?.id || 'prest-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      created_at: prev?.created_at || now,
      updated_at: now,
    };
    this.guardarPrestamoInterno(prestamo, m);
    AuditService.log({
      mode: m,
      action: prev ? 'editar' : 'crear',
      entity: 'prestamo',
      entityId: prestamo.id,
      summary: `Crédito ${prestamo.name} ${prev ? 'actualizado' : 'creado'}: debe ${prestamo.currency} ${prestamo.saldo_inicial} al inicio`,
    });
    return prestamo;
  },

  // Solo se puede borrar si no tiene pagos ni desembolsos que movieron cuentas (anúlalos antes)
  deletePrestamo(id: string, mode?: AppMode): boolean {
    const m = mode || this.getAppMode();
    const cur = this.getAllPrestamos(m).find((p) => p.id === id);
    if (!cur) return false;
    if (movimientosActivos(cur).some((x) => x.tipo !== 'cargo')) return false;
    this.guardarPrestamoInterno({ ...cur, deleted: true, is_active: false, updated_at: new Date().toISOString() }, m);
    AuditService.log({ mode: m, action: 'eliminar', entity: 'prestamo', entityId: id, summary: `Crédito ${cur.name} eliminado` });
    return true;
  },

  // Registra un pago, un cargo o un desembolso. Un pago queda completo como gasto (que saca el dinero de la cuenta).
  addPrestamoMovimiento(
    prestamoId: string,
    mov: Omit<PrestamoMovimiento, 'id' | 'created_at' | 'updated_at' | 'expense_id'>,
    mode?: AppMode
  ): PrestamoMovimiento {
    const m = mode || this.getAppMode();
    const p = this.getAllPrestamos(m).find((x) => x.id === prestamoId);
    if (!p) throw new Error('No se encontró el crédito');
    const tocaCuenta = mov.tipo !== 'cargo' && !!mov.account_id;
    if (tocaCuenta) this.assertDayOpen(mov.date, m, 'registrar un pago de crédito');
    const now = new Date().toISOString();
    const nuevo: PrestamoMovimiento = {
      ...mov,
      id: 'pmov-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      created_at: now,
      updated_at: now,
    };
    if (!tocaCuenta) {
      delete nuevo.account_id;
      delete nuevo.monto_cuenta;
      delete nuevo.interes_cuenta;
      delete nuevo.interes_usd;
    }
    const acc = tocaCuenta ? this.getAccounts(m).find((a) => a.id === mov.account_id) : undefined;

    if (mov.tipo === 'pago' && tocaCuenta) {
      // Todo el pago (capital + intereses) queda como un gasto en Ingresos/Gastos; ese gasto saca el dinero de la cuenta.
      const total = Number(((nuevo.monto_cuenta || 0) + (nuevo.interes_cuenta || 0)).toFixed(4));
      if (total > 0) {
        const interes = nuevo.interes_cuenta || 0;
        const exp = this.addExpense(
          {
            date: mov.date,
            type: 'egreso',
            description:
              `[PAGO CRÉDITO] ${p.name}${p.acreedor ? ' - ' + p.acreedor : ''}` +
              (interes > 0 ? ` (intereses ${interes})` : '') +
              (nuevo.notes ? ' - ' + nuevo.notes : ''),
            amount: total,
            currency: acc?.currency || p.currency,
            concept: 'CREDITOS: ' + p.name,
            account_id: nuevo.account_id,
            amount_usd: nuevo.pago_usd || 0,
          },
          m
        );
        nuevo.expense_id = exp.id;
        nuevo.gasto_completo = true;
      }
    } else if (tocaCuenta && (nuevo.monto_cuenta || 0) > 0) {
      this.updateAccountBalance(nuevo.account_id!, nuevo.monto_cuenta || 0, m);
    }

    const fresh = this.getAllPrestamos(m).find((x) => x.id === prestamoId) || p;
    this.guardarPrestamoInterno({ ...fresh, movimientos: [nuevo, ...(fresh.movimientos || [])], updated_at: now }, m);
    const verbo = mov.tipo === 'pago' ? 'Pago' : mov.tipo === 'cargo' ? 'Cargo' : 'Desembolso';
    AuditService.log({
      mode: m,
      action: 'crear',
      entity: 'prestamo',
      entityId: prestamoId,
      summary: `${verbo} ${p.name}: ${p.currency} ${nuevo.capital}${acc ? ` (cuenta ${acc.name})` : ''}`,
      data: nuevo,
    });
    return nuevo;
  },

  // Anula un movimiento: devuelve el dinero a la cuenta y quita el gasto de intereses
  async anularPrestamoMovimiento(prestamoId: string, movId: string, mode?: AppMode): Promise<void> {
    const m = mode || this.getAppMode();
    const p = this.getAllPrestamos(m).find((x) => x.id === prestamoId);
    const mov = p?.movimientos.find((x) => x.id === movId);
    if (!p || !mov || mov.anulado) return;
    if (mov.account_id) this.assertDayOpen(mov.date, m, 'anular un pago de crédito');
    if (!mov.gasto_completo && mov.account_id && (mov.monto_cuenta || 0) > 0) {
      this.updateAccountBalance(mov.account_id, mov.tipo === 'pago' ? mov.monto_cuenta || 0 : -(mov.monto_cuenta || 0), m);
    }
    if (mov.expense_id) await this.deleteExpense(mov.expense_id, m);
    const now = new Date().toISOString();
    const fresh = this.getAllPrestamos(m).find((x) => x.id === prestamoId) || p;
    this.guardarPrestamoInterno(
      {
        ...fresh,
        movimientos: (fresh.movimientos || []).map((x) => (x.id === movId ? { ...x, anulado: true, updated_at: now } : x)),
        updated_at: now,
      },
      m
    );
    AuditService.log({
      mode: m,
      action: 'eliminar',
      entity: 'prestamo',
      entityId: prestamoId,
      summary: `Anulado ${mov.tipo} de ${p.name} del ${mov.date}: ${p.currency} ${mov.capital}. Saldo ahora ${saldoPrestamo({ ...fresh, movimientos: fresh.movimientos.map((x) => (x.id === movId ? { ...x, anulado: true } : x)) })}`,
    });
  },

  // Service Expenses (Servicios Públicos, Alquiler, Internet, etc.)
  getServiceExpenses(mode?: AppMode): ServiceExpense[] {
    const m = mode || this.getAppMode();
    return getFromStorage<ServiceExpense[]>(this.getServiceExpensesKey(m), []);
  },

  addServiceExpense(service: Omit<ServiceExpense, 'id' | 'created_at'>, mode?: AppMode): ServiceExpense {
    const m = mode || this.getAppMode();
    const all = this.getServiceExpenses(m);

    // Registrar egreso contable automático
    const catLabel = service.category.replace(/_/g, ' ');
    const exp = this.addExpense({
      date: service.date,
      type: 'egreso',
      description: `[SERVICIO - ${catLabel}] ${service.description}${service.invoice_number ? ' - Fac/Ref: ' + service.invoice_number : ''}`,
      amount: service.amount,
      currency: service.currency,
      concept: 'SERVICIOS: ' + service.category,
      account_id: service.account_id,
      amount_usd: service.amount_usd,
    }, m);

    const newServ: ServiceExpense = {
      ...service,
      id: 'srv-' + Date.now(),
      expense_id: exp.id,
      created_at: new Date().toISOString(),
    };
    unmarkDeleted(newServ.id);
    all.unshift(newServ);
    saveToStorage(this.getServiceExpensesKey(m), all);
    SupabaseSyncService.upsertServiceExpense(newServ, m).catch(() => {});

    return newServ;
  },

  async deleteServiceExpense(id: string, mode?: AppMode): Promise<void> {
    const m = mode || this.getAppMode();
    const all = this.getServiceExpenses(m);
    const srv = all.find((s) => s.id === id);
    if (srv) this.assertDayOpen(srv.date, m, 'anular un gasto de servicio');
    markAsDeleted(id);
    if (srv) {
      if (srv.expense_id) {
        await this.deleteExpense(srv.expense_id, m);
      } else {
        const allExpenses = this.getExpenses(m);
        const linkedExp = allExpenses.find((e) =>
          e.concept.startsWith('SERVICIOS') &&
          e.date === srv.date &&
          e.amount === srv.amount &&
          e.description.includes(srv.description)
        );
        if (linkedExp) {
          await this.deleteExpense(linkedExp.id, m);
        } else if (srv.account_id && srv.amount > 0) {
          this.updateAccountBalance(srv.account_id, srv.amount, m);
        }
      }
    }
    saveToStorage(this.getServiceExpensesKey(m), all.filter((s) => s.id !== id));
    await SupabaseSyncService.deleteServiceExpense(id, m).catch(() => {});
  },

  async masterResetToZero(targetMode: AppMode | 'both' = 'both'): Promise<void> {
    if (typeof window === 'undefined') return;
    const modes: AppMode[] = targetMode === 'both' ? ['detal', 'mayor'] : [targetMode];
    for (const m of modes) {
      AuditService.log({
        mode: m,
        action: 'eliminar',
        entity: 'sistema',
        entityId: 'reset-total',
        summary: 'Reseteo maestro: se borraron todos los datos de ' + m.toUpperCase(),
      });
      saveToStorage(this.getAdjustmentsKey(m), []);
      saveToStorage(this.getRemesasKey(m), []);
      saveToStorage(this.getRemitentesKey(m), []);
      saveToStorage(this.getAccountsKey(m), []);
      saveToStorage(this.getClientsKey(m), []);
      saveToStorage(this.getSuppliersKey(m), []);
      saveToStorage(this.getDebtorsKey(m), []);
      saveToStorage(this.getDebtPaymentsKey(m), []);
      saveToStorage(this.getTransactionsDetalKey(m), []);
      saveToStorage(this.getTransactionsMayorKey(m), []);
      saveToStorage(this.getTransfersKey(m), []);
      saveToStorage(this.getExpensesKey(m), []);
      saveToStorage(this.getClosuresKey(m), []);
      saveToStorage(this.getDailyReportsKey(m), []);
      saveToStorage(this.getSupplierPurchasesKey(m), []);
      saveToStorage(this.getSupplierPaymentsKey(m), []);
      saveToStorage(this.getEmployeesKey(m), []);
      saveToStorage(this.getPayrollPaymentsKey(m), []);
      saveToStorage(this.getServiceExpensesKey(m), []);
    }
    if (targetMode === 'both') {
      localStorage.removeItem('cambiosjk_accounts_v1');
      localStorage.removeItem('cambiosjk_clients_v1');
      localStorage.removeItem('cambiosjk_suppliers_v1');
      localStorage.removeItem('cambiosjk_detal_v1');
      localStorage.removeItem('cambiosjk_mayor_v1');
      localStorage.removeItem('cambiosjk_debtors_v1');
      localStorage.removeItem('cambiosjk_debt_payments_v1');
    }
    await SupabaseSyncService.truncateAllTables(targetMode).catch(() => {});
  },

  async resetBalancesToZero(targetMode: AppMode | 'both' = 'both'): Promise<void> {
    if (typeof window === 'undefined') return;
    const modes: AppMode[] = targetMode === 'both' ? ['detal', 'mayor'] : [targetMode];
    for (const m of modes) {
      AuditService.log({
        mode: m,
        action: 'eliminar',
        entity: 'sistema',
        entityId: 'reset-saldos',
        summary: 'Reseteo de saldos a cero y borrado de operaciones de ' + m.toUpperCase(),
      });
      saveToStorage(this.getAdjustmentsKey(m), []);
      saveToStorage(this.getRemesasKey(m), []);
      const accs = this.getAccounts(m).map((a) => ({ ...a, current_balance: 0, initial_balance: 0 }));
      saveToStorage(this.getAccountsKey(m), accs);

      const supps = this.getSuppliers(m).map((s) => ({ ...s, current_debt_usd: 0 }));
      saveToStorage(this.getSuppliersKey(m), supps);

      saveToStorage(this.getDebtorsKey(m), []);
      saveToStorage(this.getDebtPaymentsKey(m), []);
      saveToStorage(this.getTransactionsDetalKey(m), []);
      saveToStorage(this.getTransactionsMayorKey(m), []);
      saveToStorage(this.getTransfersKey(m), []);
      saveToStorage(this.getExpensesKey(m), []);
      saveToStorage(this.getClosuresKey(m), []);
      saveToStorage(this.getDailyReportsKey(m), []);
      saveToStorage(this.getSupplierPurchasesKey(m), []);
      saveToStorage(this.getSupplierPaymentsKey(m), []);
      saveToStorage(this.getPayrollPaymentsKey(m), []);
      saveToStorage(this.getServiceExpensesKey(m), []);
    }
    if (targetMode === 'both') {
      localStorage.removeItem('cambiosjk_accounts_v1');
      localStorage.removeItem('cambiosjk_clients_v1');
      localStorage.removeItem('cambiosjk_suppliers_v1');
      localStorage.removeItem('cambiosjk_detal_v1');
      localStorage.removeItem('cambiosjk_mayor_v1');
      localStorage.removeItem('cambiosjk_debtors_v1');
      localStorage.removeItem('cambiosjk_debt_payments_v1');
    }
    await SupabaseSyncService.resetBalancesToZeroInSupabase(targetMode).catch(() => {});
  },
};


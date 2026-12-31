// "Sale por el Mayor": una venta de Detal cobrada en una cuenta de Detal cuya transferencia
// al beneficiario sale de una cuenta del Mayor (Colombia, Chile, Zelle, etc.).
// - En Detal la venta no mueve ninguna cuenta de salida: queda marcada con VIA_MAYOR y
//   se anota una compra al proveedor que representa al Mayor (sube la deuda con él).
// - En el Mayor se crea una venta por cobrar al cliente que representa a Detal, que sale
//   de la cuenta del Mayor elegida.
// Las tres piezas quedan enlazadas por el id de la venta de Detal.

export const VIA_MAYOR = 'VIA_MAYOR';

export function isViaMayor(paidAccountId?: string): boolean {
  return paidAccountId === VIA_MAYOR;
}

// Venta en el Mayor creada desde una venta de Detal
export function mayorTxIdFor(detalTxId: string): string {
  return 'vm-' + detalTxId;
}

// Compra al proveedor (en Detal) creada desde una venta de Detal
export function purchaseIdFor(detalTxId: string): string {
  return 'pur-vm-' + detalTxId;
}

// Si es una venta del Mayor creada desde Detal, el id de la venta de Detal
export function detalTxIdFromMayorTx(mayorTxId: string): string | null {
  return mayorTxId.startsWith('vm-') ? mayorTxId.slice(3) : null;
}

export function isLinkedViaMayor(tx: { id: string; paid_account_id?: string }): boolean {
  return isViaMayor(tx.paid_account_id) || detalTxIdFromMayorTx(tx.id) !== null;
}

// Preferencias del formulario (proveedor en Detal, cliente en el Mayor) en este dispositivo
const PREFS_KEY = 'cambiosjk_via_mayor_prefs_v1';

export interface ViaMayorPrefs {
  supplier_id?: string;
  mayor_client?: string;
}

export function loadViaMayorPrefs(): ViaMayorPrefs {
  if (typeof window === 'undefined') return {};
  try {
    return JSON.parse(window.localStorage.getItem(PREFS_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

export function saveViaMayorPrefs(prefs: ViaMayorPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* sin espacio: no pasa nada */
  }
}

// Mismas fórmulas del formulario de Ventas: USD/USDT y monedas locales dividen, EUR multiplica.
export function usdFromAmount(currency: string, amount: number, rate: number): number {
  if (!(amount > 0) || !(rate > 0)) return 0;
  return currency === 'EUR' ? amount * rate : amount / rate;
}

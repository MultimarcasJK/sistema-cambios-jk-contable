import { Prestamo, PrestamoMovimiento, PrestamoTipo } from '@/types';
import { venceEn } from './gastos-fijos';

// Préstamos, créditos de carro, préstamos bancarios y tarjetas de crédito: lo que la empresa DEBE.
// Lógica pura (sin localStorage ni Supabase) para poder probarla.

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

export const TIPOS_PRESTAMO: { key: PrestamoTipo; label: string }[] = [
  { key: 'carro', label: 'Crédito de carro' },
  { key: 'banco', label: 'Préstamo bancario' },
  { key: 'tdc', label: 'Tarjeta de crédito' },
  { key: 'otro', label: 'Otro préstamo' },
];

export function tipoLabel(tipo: PrestamoTipo | string): string {
  return TIPOS_PRESTAMO.find((t) => t.key === tipo)?.label || 'Préstamo';
}

export function movimientosActivos(p: Prestamo): PrestamoMovimiento[] {
  return (p.movimientos || []).filter((m) => m && !m.anulado);
}

// Lo que se debe hoy, en la moneda del crédito
export function saldoPrestamo(p: Prestamo): number {
  let saldo = Number(p.saldo_inicial) || 0;
  movimientosActivos(p).forEach((m) => {
    if (m.tipo === 'pago') saldo -= m.capital || 0;
    else saldo += m.capital || 0;
  });
  return r2(saldo);
}

// Cuántas cuotas lleva pagadas (las de antes + los pagos marcados como cuota)
export function cuotasPagadas(p: Prestamo): number {
  const enSistema = movimientosActivos(p).filter((m) => m.tipo === 'pago' && m.es_cuota !== false).length;
  return (Number(p.cuotas_pagadas_antes) || 0) + enSistema;
}

export function cuotasRestantes(p: Prestamo): number | null {
  if (!p.total_cuotas || p.total_cuotas <= 0) return null;
  return Math.max(0, p.total_cuotas - cuotasPagadas(p));
}

export type EstadoCuota = 'pagada' | 'pendiente' | 'por_vencer' | 'vencida' | 'saldado' | 'sin_cuota';

export interface CuotaDelMes {
  estado: EstadoCuota;
  vence?: string;
  pagos: PrestamoMovimiento[];
}

// Estado de la cuota de un mes. "por_vencer" = faltan 5 días o menos.
export function cuotaDelMes(p: Prestamo, mes: string, hoy: string): CuotaDelMes {
  const pagos = movimientosActivos(p).filter((m) => m.tipo === 'pago' && m.es_cuota !== false && (m.date || '').startsWith(mes));
  if (saldoPrestamo(p) <= 0.005 && pagos.length === 0) return { estado: 'saldado', pagos };
  if (!p.dia_pago || !(p.cuota && p.cuota > 0)) return { estado: pagos.length ? 'pagada' : 'sin_cuota', pagos };
  const vence = venceEn(mes, p.dia_pago);
  if (pagos.length > 0) return { estado: 'pagada', vence, pagos };
  if (hoy > vence) return { estado: 'vencida', vence, pagos };
  const dias = (new Date(vence + 'T00:00:00').getTime() - new Date(hoy + 'T00:00:00').getTime()) / 86400000;
  return { estado: dias <= 5 ? 'por_vencer' : 'pendiente', vence, pagos };
}

const mesSiguiente = (mes: string): string => {
  const [y, m] = mes.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
};

export const nombreMesCorto = (mes: string): string => {
  const [y, m] = mes.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('es-ES', { month: 'short', year: 'numeric' });
};

export interface EstadoCuotas {
  estado: EstadoCuota;
  vence?: string; // la cuota más vieja sin pagar, o la del mes
  atrasadas: string[]; // meses (YYYY-MM) con la cuota vencida y sin pagar, del más viejo al más nuevo
  montoAtrasado: number; // atrasadas × cuota (aproximado si la cuota cambia)
  montoPorPagar: number; // atrasado + la cuota del mes si todavía no vence y no está pagada
}

// Todas las cuotas: cuenta cada mes desde "pendiente_desde" (o desde que se anotó el crédito) y
// los pagos marcados como cuota cubren primero los meses más viejos.
export function estadoCuotas(p: Prestamo, hoy: string): EstadoCuotas {
  const vacio = { atrasadas: [] as string[], montoAtrasado: 0, montoPorPagar: 0 };
  const mesHoy = hoy.slice(0, 7);
  if (saldoPrestamo(p) <= 0.005) return { estado: 'saldado', ...vacio };
  if (!p.dia_pago) return { estado: 'sin_cuota', ...vacio };
  const dia = p.dia_pago;
  const cuota = Number(p.cuota) || 0;
  const desde = p.pendiente_desde || (p.created_at || hoy).slice(0, 7);

  const vencidos: string[] = [];
  for (let m = desde; m <= mesHoy; m = mesSiguiente(m)) {
    if (hoy > venceEn(m, dia)) vencidos.push(m);
  }
  const pagados = movimientosActivos(p).filter((m) => m.tipo === 'pago' && m.es_cuota !== false && (m.date || '') >= desde + '-01').length;
  let atrasadas = vencidos.slice(pagados);
  const rest = cuotasRestantes(p);
  if (rest !== null) atrasadas = atrasadas.slice(0, rest);
  const montoAtrasado = r2(atrasadas.length * cuota);

  // La cuota de este mes, si todavía no vence
  const venceHoy = venceEn(mesHoy, dia);
  const mesNoVence = desde <= mesHoy && !vencidos.includes(mesHoy);
  const mesCubierto = !mesNoVence || pagados > vencidos.length || rest === 0;
  const montoPorPagar = r2(montoAtrasado + (mesNoVence && !mesCubierto ? cuota : 0));

  if (atrasadas.length > 0) return { estado: 'vencida', vence: venceEn(atrasadas[0], dia), atrasadas, montoAtrasado, montoPorPagar };
  if (mesNoVence && !mesCubierto) {
    const dias = (new Date(venceHoy + 'T00:00:00').getTime() - new Date(hoy + 'T00:00:00').getTime()) / 86400000;
    return { estado: dias <= 5 ? 'por_vencer' : 'pendiente', vence: venceHoy, atrasadas, montoAtrasado, montoPorPagar };
  }
  return { estado: 'pagada', vence: venceHoy, atrasadas, montoAtrasado, montoPorPagar };
}

// Total adeudado por moneda (solo créditos con saldo pendiente)
export function totalesPorMoneda(prestamos: Prestamo[]): Record<string, number> {
  const out: Record<string, number> = {};
  prestamos
    .filter((p) => p && !p.deleted)
    .forEach((p) => {
      const s = saldoPrestamo(p);
      if (s > 0.005) out[p.currency] = r2((out[p.currency] || 0) + s);
    });
  return out;
}

// Une la copia local con la de Supabase. Los datos del crédito: gana la edición más reciente.
// Los movimientos se juntan por id (y en cada uno gana el más reciente), así dos equipos que
// registran pagos a la vez no se pisan.
export function unirPrestamos(local: Prestamo[], remoto: Prestamo[]): { merged: Prestamo[]; subir: Prestamo[] } {
  const byId = new Map<string, Prestamo>();
  remoto.forEach((r) => r && r.id && byId.set(r.id, { ...r, movimientos: r.movimientos || [] }));
  const subir: Prestamo[] = [];
  local.forEach((l) => {
    if (!l || !l.id) return;
    const r = byId.get(l.id);
    if (!r) {
      byId.set(l.id, l);
      subir.push(l);
      return;
    }
    const base = (l.updated_at || '') > (r.updated_at || '') ? l : r;
    const movs = new Map<string, PrestamoMovimiento>();
    (r.movimientos || []).forEach((m) => m && m.id && movs.set(m.id, m));
    let localTieneMas = base === l;
    (l.movimientos || []).forEach((m) => {
      if (!m || !m.id) return;
      const rm = movs.get(m.id);
      if (!rm || (m.updated_at || '') > (rm.updated_at || '')) {
        movs.set(m.id, m);
        localTieneMas = true;
      }
    });
    const movimientos = Array.from(movs.values()).sort(
      (a, b) => (b.date || '').localeCompare(a.date || '') || (b.created_at || '').localeCompare(a.created_at || '')
    );
    const updated_at = [l.updated_at || '', r.updated_at || ''].sort().pop() as string;
    const merged: Prestamo = { ...base, movimientos, updated_at };
    byId.set(l.id, merged);
    if (localTieneMas) subir.push(merged);
  });
  return { merged: Array.from(byId.values()), subir };
}

export interface FilaEstadoCuenta {
  id: string;
  date: string;
  concepto: string;
  cargo: number; // sube la deuda (moneda del crédito)
  abono: number; // baja la deuda (moneda del crédito)
  saldo: number; // deuda después de este movimiento
  interes?: number; // intereses pagados aparte (moneda de la cuenta)
  account_id?: string;
  notes?: string;
  movId?: string; // id del movimiento (para anular); la fila inicial no tiene
}

export interface EstadoCuentaPrestamo {
  saldoAnterior: number; // deuda al empezar el período
  filas: FilaEstadoCuenta[];
  totalCargos: number;
  totalAbonos: number;
  totalIntereses: number; // en moneda de la cuenta; solo se suman si todas las cuentas son de la misma moneda
  saldoFinal: number;
}

export function conceptoMovimiento(m: PrestamoMovimiento): string {
  if (m.tipo === 'pago') return m.es_cuota === false ? 'Abono extra' : 'Pago de cuota';
  if (m.tipo === 'desembolso') return 'Préstamo recibido';
  return m.cargo_tipo === 'interes' ? 'Intereses cargados' : 'Compra / cargo';
}

// Estado de cuenta del crédito, como el de un banco: cada movimiento con la deuda que queda.
// desde / hasta (YYYY-MM-DD) son opcionales; lo anterior a "desde" entra en el saldo anterior.
export function estadoDeCuentaPrestamo(p: Prestamo, desde?: string, hasta?: string): EstadoCuentaPrestamo {
  const ini = Number(p.saldo_inicial) || 0;
  const todos: FilaEstadoCuenta[] = [
    { id: 'ini', date: p.fecha_inicio || (p.created_at || '').slice(0, 10), concepto: 'Deuda al anotarlo', cargo: ini > 0 ? ini : 0, abono: ini < 0 ? -ini : 0, saldo: 0, notes: p.notes },
    ...movimientosActivos(p)
      .slice()
      .sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.created_at || '').localeCompare(b.created_at || ''))
      .map((m) => ({
        id: m.id,
        movId: m.id,
        date: m.date,
        concepto: conceptoMovimiento(m),
        cargo: m.tipo === 'pago' ? 0 : m.capital || 0,
        abono: m.tipo === 'pago' ? m.capital || 0 : 0,
        saldo: 0,
        interes: m.interes_cuenta || undefined,
        account_id: m.account_id,
        notes: m.notes,
      })),
  ];
  let saldo = 0;
  todos.forEach((f) => {
    saldo = r2(saldo + f.cargo - f.abono);
    f.saldo = saldo;
  });
  const antes = desde ? todos.filter((f) => f.date < desde) : [];
  const saldoAnterior = antes.length ? antes[antes.length - 1].saldo : 0;
  const filas = todos.filter((f) => (!desde || f.date >= desde) && (!hasta || f.date <= hasta));
  return {
    saldoAnterior,
    filas,
    totalCargos: r2(filas.reduce((s, f) => s + f.cargo, 0)),
    totalAbonos: r2(filas.reduce((s, f) => s + f.abono, 0)),
    totalIntereses: r2(filas.reduce((s, f) => s + (f.interes || 0), 0)),
    saldoFinal: filas.length ? filas[filas.length - 1].saldo : saldoAnterior,
  };
}

// Interés aproximado de un mes con la tasa anual del crédito (saldo × tasa ÷ 12), en su moneda.
// Es solo una sugerencia: el monto real lo da el banco.
export function interesSugerido(p: Prestamo): number {
  const tasa = Number(p.tasa_anual) || 0;
  const saldo = saldoPrestamo(p);
  if (!(tasa > 0) || !(saldo > 0)) return 0;
  return r2((saldo * tasa) / 100 / 12);
}

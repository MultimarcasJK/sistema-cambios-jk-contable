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

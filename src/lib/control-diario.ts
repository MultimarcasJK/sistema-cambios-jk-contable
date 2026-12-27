import {
  Expense,
  Prestamo,
  Remesa,
  TransactionDetal,
  TransactionMayor,
} from '@/types';
import { isAparte } from './aparte';
import { remesaUsd, resumenPeriodo, sumarDias } from './dashboard-metrics';
import { estadoCuotas, EstadoCuota, saldoPrestamo } from './prestamos';

// Lógica pura del módulo "Semáforo y Alcancía Diaria".
// Consolida Detal + Mayor en vivo para controlar la meta diaria de ganancia,
// cuánto guardar hoy (fijos + deudas) y el tope semanal de gastos operativos.

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

export const CONTROL_DIARIO_CONFIG_KEY = 'cambiosjk_control_diario_config_v2';

export type SemaforoEstado = 'verde' | 'amarillo' | 'rojo';

export interface MetaControlDiario {
  metaLibreSemanal: number; // USD limpios/semana para deudas y ahorro
  topeGastosSemanal: number; // USD máximos de gastos operativos/nómina/alquiler por semana
  reservaFijosSemanal: number; // USD/semana reservados para alquiler de cuentas y fijos
  diasSemana: number; // 1..7 días operativos a la semana
}

export const DEFAULT_META_CONTROL_DIARIO: MetaControlDiario = {
  metaLibreSemanal: 1000,
  topeGastosSemanal: 525,
  reservaFijosSemanal: 80,
  diasSemana: 7,
};

function sanitizeNumber(v: unknown, fallback: number, min = 0): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) return fallback;
  return r2(n);
}

export function normalizeMetaControlDiario(raw?: Partial<MetaControlDiario> | null): MetaControlDiario {
  const d = DEFAULT_META_CONTROL_DIARIO;
  const diasRaw = Number(raw?.diasSemana);
  const diasSemana = Number.isFinite(diasRaw) ? Math.max(1, Math.min(7, Math.round(diasRaw))) : d.diasSemana;
  return {
    metaLibreSemanal: sanitizeNumber(raw?.metaLibreSemanal, d.metaLibreSemanal, 0),
    topeGastosSemanal: sanitizeNumber(raw?.topeGastosSemanal, d.topeGastosSemanal, 0),
    reservaFijosSemanal: sanitizeNumber(raw?.reservaFijosSemanal, d.reservaFijosSemanal, 0),
    diasSemana,
  };
}

export function loadMetaControlDiario(): MetaControlDiario {
  if (typeof window === 'undefined') return { ...DEFAULT_META_CONTROL_DIARIO };
  try {
    const raw = localStorage.getItem(CONTROL_DIARIO_CONFIG_KEY);
    if (!raw) return { ...DEFAULT_META_CONTROL_DIARIO };
    const parsed = JSON.parse(raw) as Partial<MetaControlDiario>;
    return normalizeMetaControlDiario(parsed);
  } catch {
    return { ...DEFAULT_META_CONTROL_DIARIO };
  }
}

export function saveMetaControlDiario(meta: MetaControlDiario): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(CONTROL_DIARIO_CONFIG_KEY, JSON.stringify(normalizeMetaControlDiario(meta)));
  } catch {
    // sin espacio o almacenamiento bloqueado: no interrumpir la vista
  }
}

// Identifica pagos de créditos/intereses creados desde Préstamos y TDC.
// No deben contarse como gasto operativo semanal para no disparar falsa alarma roja.
export function esGastoDeudaBancaria(e: Pick<Expense, 'concept' | 'description'> | null | undefined): boolean {
  if (!e) return false;
  const concept = (e.concept || '').trim().toUpperCase();
  const desc = (e.description || '').trim().toUpperCase();
  return (
    concept.startsWith('CREDITOS:') ||
    concept.startsWith('INTERESES:') ||
    desc.startsWith('[PAGO CRÉDITO]') ||
    desc.startsWith('[PAGO CREDITO]') ||
    desc.startsWith('[INTERESES]')
  );
}

// Calcula la semana lunes→domingo que contiene la fecha `hoy` (YYYY-MM-DD).
export function rangoSemanaActual(hoy: string): {
  lunes: string;
  domingo: string;
  diasTranscurridos: number;
} {
  const [y, m, d] = hoy.split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, d || 1, 12);
  const dow = dt.getDay(); // 0 = domingo, 1 = lunes, ...
  const diff = dow === 0 ? 6 : dow - 1;
  const lunes = sumarDias(hoy, -diff);
  const domingo = sumarDias(lunes, 6);
  return { lunes, domingo, diasTranscurridos: diff + 1 };
}

export interface FuentesModo {
  detalTxs: TransactionDetal[];
  mayorTxs: TransactionMayor[];
  remesas: Remesa[];
  expenses: Expense[];
}

export interface FuentesControlDiario {
  detal: FuentesModo;
  mayor: FuentesModo;
  proveedoresDeudaUsd: number;
  prestamos: Prestamo[];
}

export interface MargenesRecientes {
  detalPct: number;
  mayorPct: number;
  detalEsEstimado: boolean;
  mayorEsEstimado: boolean;
}

const FALLBACK_MARGEN_DETAL_PCT = 7.19;
const FALLBACK_MARGEN_MAYOR_PCT = 0.93;

export function calcularMargenesRecientes(
  detal: FuentesModo,
  mayor: FuentesModo,
  hoy: string,
  dias = 14
): MargenesRecientes {
  const ventana = Math.max(1, Math.round(dias));
  const desde = sumarDias(hoy, -(ventana - 1));
  const resDetal = resumenPeriodo(detal, desde, hoy);
  const resMayor = resumenPeriodo(mayor, desde, hoy);

  const detalReal = resDetal.volumen > 0 && resDetal.bruta > 0;
  const mayorReal = resMayor.volumen > 0 && resMayor.bruta > 0;

  return {
    detalPct: detalReal ? r2((resDetal.bruta / resDetal.volumen) * 100) : FALLBACK_MARGEN_DETAL_PCT,
    mayorPct: mayorReal ? r2((resMayor.bruta / resMayor.volumen) * 100) : FALLBACK_MARGEN_MAYOR_PCT,
    detalEsEstimado: !detalReal,
    mayorEsEstimado: !mayorReal,
  };
}

export interface CuotaPrioritaria {
  id: string;
  name: string;
  cuota: number;
  currency: string;
  atrasadasCount: number;
  montoAtrasado: number;
  vence?: string;
  estado: EstadoCuota;
  tasaAnual?: number;
  accountId?: string;
}

export interface ResumenControlDiario {
  hoy: string;
  semana: { lunes: string; domingo: string; diasTranscurridos: number };
  config: MetaControlDiario;
  margenes: MargenesRecientes;
  // Metas derivadas
  metaBrutaSemanal: number;
  metaBrutaDiaria: number;
  topeGastoDiario: number;
  reservaFijosDiaria: number;
  metaGuardarDeudasDiaria: number;
  // Día seleccionado
  volumenHoy: number;
  gananciaDetalHoy: number;
  gananciaMayorHoy: number;
  gananciaBrutaHoy: number;
  gastosOperativosHoy: number;
  pagosDeudaHoy: number;
  fugaAparteHoy: number;
  netoOperativoHoy: number;
  porcentajeMetaHoy: number;
  faltaGananciaHoy: number;
  faltaVenderSoloMayorUsd: number;
  faltaVenderSoloDetalUsd: number;
  semaforoHoy: SemaforoEstado;
  // Alcancía ("Cuánto Guardar Hoy")
  totalGuardarHoy: number;
  apartarFijosHoy: number;
  apartarDeudasHoy: number;
  capitalProveedoresIntocable: number;
  // Semana (lunes → hoy)
  volumenSemana: number;
  gananciaBrutaSemana: number;
  gastosOperativosSemana: number;
  pagosDeudaSemana: number;
  fugaAparteSemana: number;
  libreSemana: number;
  disponibleEnBoteSemana: number;
  porcentajeMetaSemana: number;
  porcentajeTopeGasto: number;
  excesoGastoSemana: number;
  semaforoGastos: SemaforoEstado;
  // Préstamos prioritarios (top 4)
  cuotasPrioritarias: CuotaPrioritaria[];
}

const enRango = (d: string | undefined, desde: string, hasta: string) => !!d && d >= desde && d <= hasta;

function montoUsdDeGasto(e: Expense): number {
  const n = Number(e.amount_usd);
  if (Number.isFinite(n) && n !== 0) return n;
  const cur = (e.currency || 'USD').toUpperCase();
  if (cur === 'USD' || cur === 'USDT') return Number(e.amount) || 0;
  return 0;
}

function volumenDeModo(f: FuentesModo, desde: string, hasta: string): number {
  const detalVol = (f.detalTxs || [])
    .filter((t) => t && enRango(t.date, desde, hasta))
    .reduce((s, t) => s + (Number(t.total_to_pay) || 0), 0);
  const mayorVol = (f.mayorTxs || [])
    .filter((t) => t && enRango(t.date, desde, hasta))
    .reduce((s, t) => s + (Number(t.total_to_pay) || 0), 0);
  const remVol = (f.remesas || [])
    .filter((r) => r && r.estado !== 'anulada' && enRango(r.date, desde, hasta))
    .reduce((s, r) => s + remesaUsd(r), 0);
  return r2(detalVol + mayorVol + remVol);
}

// Ganancia bruta del modo = ventas detal + ventas mayor + remesas pagadas + ingresos extra (sin dinero aparte)
function gananciaBrutaDeModo(f: FuentesModo, desde: string, hasta: string): number {
  const r = resumenPeriodo(f, desde, hasta);
  return r2(r.bruta + r.ingresos);
}

function clasificarEgresos(
  expenses: Expense[],
  desde: string,
  hasta: string
): { operativos: number; deuda: number; fugaAparte: number } {
  let operativos = 0;
  let deuda = 0;
  let aparteNetoSalidas = 0;

  (expenses || []).forEach((e) => {
    if (!e || !enRango(e.date, desde, hasta)) return;
    const usd = montoUsdDeGasto(e);
    if (isAparte(e)) {
      // salidas suman fuga; entradas restan fuga
      aparteNetoSalidas += e.type === 'ingreso' ? -usd : usd;
      return;
    }
    if (e.type === 'ingreso') return;
    if (esGastoDeudaBancaria(e)) {
      deuda += usd;
    } else {
      operativos += usd;
    }
  });

  return {
    operativos: r2(operativos),
    deuda: r2(deuda),
    fugaAparte: r2(Math.max(0, aparteNetoSalidas)),
  };
}

export function calcularControlDiario(
  fuentes: FuentesControlDiario,
  hoy: string,
  rawConfig: MetaControlDiario = DEFAULT_META_CONTROL_DIARIO
): ResumenControlDiario {
  const config = normalizeMetaControlDiario(rawConfig);
  const semana = rangoSemanaActual(hoy);
  const margenes = calcularMargenesRecientes(fuentes.detal, fuentes.mayor, hoy, 14);

  const dias = config.diasSemana;
  const metaBrutaSemanal = r2(config.metaLibreSemanal + config.topeGastosSemanal);
  const metaBrutaDiaria = r2(metaBrutaSemanal / dias);
  const topeGastoDiario = r2(config.topeGastosSemanal / dias);
  const reservaFijosDiaria = r2(config.reservaFijosSemanal / dias);
  const metaGuardarDeudasDiaria = r2(config.metaLibreSemanal / dias);

  // Hoy
  const volumenHoy = r2(volumenDeModo(fuentes.detal, hoy, hoy) + volumenDeModo(fuentes.mayor, hoy, hoy));
  const gananciaDetalHoy = gananciaBrutaDeModo(fuentes.detal, hoy, hoy);
  const gananciaMayorHoy = gananciaBrutaDeModo(fuentes.mayor, hoy, hoy);
  const gananciaBrutaHoy = r2(gananciaDetalHoy + gananciaMayorHoy);

  const expensesAmbos = [...(fuentes.detal.expenses || []), ...(fuentes.mayor.expenses || [])];
  const egrHoy = clasificarEgresos(expensesAmbos, hoy, hoy);

  const netoOperativoHoy = r2(gananciaBrutaHoy - egrHoy.operativos);
  const porcentajeMetaHoy = metaBrutaDiaria > 0 ? r2((gananciaBrutaHoy / metaBrutaDiaria) * 100) : 0;
  const faltaGananciaHoy = r2(Math.max(0, metaBrutaDiaria - gananciaBrutaHoy));
  const faltaVenderSoloMayorUsd =
    margenes.mayorPct > 0 ? r2(faltaGananciaHoy / (margenes.mayorPct / 100)) : 0;
  const faltaVenderSoloDetalUsd =
    margenes.detalPct > 0 ? r2(faltaGananciaHoy / (margenes.detalPct / 100)) : 0;

  const semaforoHoy: SemaforoEstado =
    porcentajeMetaHoy >= 100 ? 'verde' : porcentajeMetaHoy >= 50 ? 'amarillo' : 'rojo';

  // Alcancía de hoy
  const totalGuardarHoy = r2(Math.max(0, netoOperativoHoy));
  const apartarFijosHoy = r2(Math.min(totalGuardarHoy, reservaFijosDiaria));
  const apartarDeudasHoy = r2(Math.max(0, totalGuardarHoy - apartarFijosHoy));
  const capitalProveedoresIntocable = r2(Math.max(0, fuentes.proveedoresDeudaUsd || 0));

  // Semana (lunes → hoy)
  const volumenSemana = r2(
    volumenDeModo(fuentes.detal, semana.lunes, hoy) + volumenDeModo(fuentes.mayor, semana.lunes, hoy)
  );
  const gananciaBrutaSemana = r2(
    gananciaBrutaDeModo(fuentes.detal, semana.lunes, hoy) +
      gananciaBrutaDeModo(fuentes.mayor, semana.lunes, hoy)
  );
  const egrSemana = clasificarEgresos(expensesAmbos, semana.lunes, hoy);
  const libreSemana = r2(gananciaBrutaSemana - egrSemana.operativos);
  const disponibleEnBoteSemana = r2(libreSemana - egrSemana.deuda);
  const porcentajeMetaSemana =
    config.metaLibreSemanal > 0 ? r2((libreSemana / config.metaLibreSemanal) * 100) : 0;
  const porcentajeTopeGasto =
    config.topeGastosSemanal > 0 ? r2((egrSemana.operativos / config.topeGastosSemanal) * 100) : 0;
  const excesoGastoSemana = r2(Math.max(0, egrSemana.operativos - config.topeGastosSemanal));

  const semaforoGastos: SemaforoEstado =
    porcentajeTopeGasto > 100
      ? 'rojo'
      : porcentajeTopeGasto > 75 || egrSemana.fugaAparte > 0
      ? 'amarillo'
      : 'verde';

  // Préstamos prioritarios (top 4)
  const cuotasPrioritarias: CuotaPrioritaria[] = (fuentes.prestamos || [])
    .filter((p) => p && !p.deleted && saldoPrestamo(p) > 0.005)
    .map((p) => {
      const est = estadoCuotas(p, hoy);
      return {
        id: p.id,
        name: p.name,
        cuota: Number(p.cuota) || 0,
        currency: p.currency || 'USD',
        atrasadasCount: est.atrasadas.length,
        montoAtrasado: est.montoAtrasado,
        vence: est.vence,
        estado: est.estado,
        tasaAnual: p.tasa_anual,
        accountId: p.account_id,
      };
    })
    .filter((c) => c.estado === 'vencida' || c.estado === 'por_vencer' || c.estado === 'pendiente')
    .sort((a, b) => {
      if (b.atrasadasCount !== a.atrasadasCount) return b.atrasadasCount - a.atrasadasCount;
      const vDiff = (b.estado === 'vencida' ? 1 : 0) - (a.estado === 'vencida' ? 1 : 0);
      if (vDiff !== 0) return vDiff;
      const tDiff = (b.tasaAnual || 0) - (a.tasaAnual || 0);
      if (tDiff !== 0) return tDiff;
      return (a.vence || '9999').localeCompare(b.vence || '9999');
    })
    .slice(0, 4);

  return {
    hoy,
    semana,
    config,
    margenes,
    metaBrutaSemanal,
    metaBrutaDiaria,
    topeGastoDiario,
    reservaFijosDiaria,
    metaGuardarDeudasDiaria,
    volumenHoy,
    gananciaDetalHoy,
    gananciaMayorHoy,
    gananciaBrutaHoy,
    gastosOperativosHoy: egrHoy.operativos,
    pagosDeudaHoy: egrHoy.deuda,
    fugaAparteHoy: egrHoy.fugaAparte,
    netoOperativoHoy,
    porcentajeMetaHoy,
    faltaGananciaHoy,
    faltaVenderSoloMayorUsd,
    faltaVenderSoloDetalUsd,
    semaforoHoy,
    totalGuardarHoy,
    apartarFijosHoy,
    apartarDeudasHoy,
    capitalProveedoresIntocable,
    volumenSemana,
    gananciaBrutaSemana,
    gastosOperativosSemana: egrSemana.operativos,
    pagosDeudaSemana: egrSemana.deuda,
    fugaAparteSemana: egrSemana.fugaAparte,
    libreSemana,
    disponibleEnBoteSemana,
    porcentajeMetaSemana,
    porcentajeTopeGasto,
    excesoGastoSemana,
    semaforoGastos,
    cuotasPrioritarias,
  };
}

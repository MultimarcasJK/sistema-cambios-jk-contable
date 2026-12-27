'use client';

import React, { useMemo, useState, useEffect } from 'react';
import {
  PiggyBank,
  Target,
  AlertTriangle,
  ShieldAlert,
  Settings,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  RotateCcw,
  CreditCard,
  TrendingUp,
} from 'lucide-react';
import { useAuth } from '@/lib/auth-context';
import { StorageService } from '@/lib/storage';
import { localDateStr } from '@/lib/dates';
import { formatCurrency } from '@/lib/formatters';
import {
  calcularControlDiario,
  DEFAULT_META_CONTROL_DIARIO,
  loadMetaControlDiario,
  MetaControlDiario,
  normalizeMetaControlDiario,
  saveMetaControlDiario,
  SemaforoEstado,
} from '@/lib/control-diario';
import { Prestamo } from '@/types';
import { TabKey } from './Navigation';

interface ControlDiarioPanelProps {
  date?: string; // YYYY-MM-DD (por defecto hoy en hora local)
  dataVersion?: unknown; // fuerza recálculo cuando cambian ventas/gastos/cuentas
  onNavigate?: (tab: TabKey) => void;
  compact?: boolean;
}

const SEMAFORO_BADGE: Record<SemaforoEstado, { label: string; cls: string; dot: string }> = {
  verde: {
    label: 'En meta',
    cls: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    dot: 'bg-emerald-500',
  },
  amarillo: {
    label: 'Atención',
    cls: 'bg-amber-50 text-amber-800 border-amber-200',
    dot: 'bg-amber-500',
  },
  rojo: {
    label: 'Alerta',
    cls: 'bg-rose-50 text-rose-700 border-rose-200',
    dot: 'bg-rose-500',
  },
};

const BARRA_COLOR: Record<SemaforoEstado, string> = {
  verde: 'bg-emerald-500',
  amarillo: 'bg-amber-500',
  rojo: 'bg-rose-500',
};

const usd = (n: number, dec = 2) => `${n < 0 ? '−' : ''}$${formatCurrency(Math.abs(n), dec)}`;

function fechaCorta(d: string): string {
  const [, m, day] = (d || '').split('-');
  const meses = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  return `${Number(day) || ''} ${meses[(Number(m) || 1) - 1] || ''}`.trim();
}

export function ControlDiarioPanel({
  date,
  dataVersion,
  onNavigate,
  compact = false,
}: ControlDiarioPanelProps) {
  const { isAdmin } = useAuth();
  const targetDate = date || localDateStr();

  const [config, setConfig] = useState<MetaControlDiario>(DEFAULT_META_CONTROL_DIARIO);
  const [draft, setDraft] = useState<MetaControlDiario>(DEFAULT_META_CONTROL_DIARIO);
  const [showConfig, setShowConfig] = useState(false);
  const [expanded, setExpanded] = useState(!compact);

  useEffect(() => {
    const loaded = loadMetaControlDiario();
    setConfig(loaded);
    setDraft(loaded);
  }, []);

  const { resumen, accountNames } = useMemo(() => {
    const detal = {
      detalTxs: StorageService.getTransactionsDetal('detal'),
      mayorTxs: StorageService.getTransactionsMayor('detal'),
      remesas: StorageService.getRemesas('detal'),
      expenses: StorageService.getExpenses('detal'),
    };
    const mayor = {
      detalTxs: StorageService.getTransactionsDetal('mayor'),
      mayorTxs: StorageService.getTransactionsMayor('mayor'),
      remesas: StorageService.getRemesas('mayor'),
      expenses: StorageService.getExpenses('mayor'),
    };

    const proveedoresDeudaUsd =
      StorageService.getSuppliers('detal').reduce((s, p) => s + Math.max(0, Number(p.current_debt_usd) || 0), 0) +
      StorageService.getSuppliers('mayor').reduce((s, p) => s + Math.max(0, Number(p.current_debt_usd) || 0), 0);

    // Unir préstamos de Mayor y Detal evitando duplicados por id
    const prestamosMap = new Map<string, Prestamo>();
    StorageService.getPrestamos('mayor').forEach((p) => p && p.id && prestamosMap.set(p.id, p));
    StorageService.getPrestamos('detal').forEach((p) => {
      if (p && p.id && !prestamosMap.has(p.id)) prestamosMap.set(p.id, p);
    });

    const accNames = new Map<string, string>();
    [...StorageService.getAccounts('detal'), ...StorageService.getAccounts('mayor')].forEach((a) => {
      if (a && a.id) accNames.set(a.id, a.name || a.bank_name || a.id);
    });

    return {
      resumen: calcularControlDiario(
        {
          detal,
          mayor,
          proveedoresDeudaUsd,
          prestamos: Array.from(prestamosMap.values()),
        },
        targetDate,
        config
      ),
      accountNames: accNames,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetDate, dataVersion, config]);

  if (!isAdmin) return null;

  const badgeDia = SEMAFORO_BADGE[resumen.semaforoHoy];
  const badgeGasto = SEMAFORO_BADGE[resumen.semaforoGastos];
  const pctDiaBar = Math.min(100, Math.max(0, resumen.porcentajeMetaHoy));
  const pctGastoBar = Math.min(100, Math.max(0, resumen.porcentajeTopeGasto));
  const pctSemanaBar = Math.min(100, Math.max(0, resumen.porcentajeMetaSemana));

  const guardarMetas = (e: React.FormEvent) => {
    e.preventDefault();
    const norm = normalizeMetaControlDiario(draft);
    setConfig(norm);
    setDraft(norm);
    saveMetaControlDiario(norm);
    setShowConfig(false);
  };

  const restaurarMetas = () => {
    const def = { ...DEFAULT_META_CONTROL_DIARIO };
    setConfig(def);
    setDraft(def);
    saveMetaControlDiario(def);
  };

  return (
    <section className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
      {/* Cabecera */}
      <div className="px-4 py-3.5 sm:px-5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-emerald-50 text-emerald-600 border border-emerald-200 flex items-center justify-center shrink-0">
            <PiggyBank className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm sm:text-base font-black text-slate-900 leading-tight">
                Semáforo y Alcancía Diaria
              </h3>
              <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">
                Detal + Mayor
              </span>
              <span className="text-[11px] text-slate-500 font-medium hidden sm:inline">
                {fechaCorta(resumen.hoy)} · Semana {fechaCorta(resumen.semana.lunes)}–{fechaCorta(resumen.semana.domingo)}
              </span>
            </div>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Meta: <b className="text-slate-800">{usd(resumen.config.metaLibreSemanal, 0)}/sem libres</b> · Tope gastos:{' '}
              <b className="text-slate-800">{usd(resumen.config.topeGastosSemanal, 0)}/sem</b>
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 text-[11px] font-bold px-2.5 py-1 rounded-full border ${badgeDia.cls}`}
            title="Estado de la meta diaria de ganancia bruta"
          >
            <span className={`w-2 h-2 rounded-full ${badgeDia.dot}`} />
            Meta hoy: {resumen.porcentajeMetaHoy.toFixed(0)}%
          </span>
          <span
            className={`inline-flex items-center gap-1.5 text-[11px] font-bold px-2.5 py-1 rounded-full border ${badgeGasto.cls}`}
            title="Estado del tope semanal de gastos operativos"
          >
            <span className={`w-2 h-2 rounded-full ${badgeGasto.dot}`} />
            Gastos: {resumen.porcentajeTopeGasto.toFixed(0)}%
          </span>
          <button
            type="button"
            onClick={() => {
              setDraft(config);
              setShowConfig((s) => !s);
              if (!expanded) setExpanded(true);
            }}
            className="inline-flex items-center gap-1 text-[11px] font-bold px-2.5 py-1.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 transition cursor-pointer"
          >
            <Settings className="w-3.5 h-3.5" />
            <span>Ajustar metas</span>
          </button>
          <button
            type="button"
            onClick={() => setExpanded((e) => !e)}
            className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 transition cursor-pointer"
            aria-label={expanded ? 'Ocultar panel' : 'Mostrar panel'}
          >
            {expanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {/* Formulario desplegable de configuración */}
      {showConfig && expanded && (
        <form
          onSubmit={guardarMetas}
          className="px-4 py-3.5 sm:px-5 bg-slate-50 border-b border-slate-200 space-y-3"
        >
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1">
                Meta libre semanal (USD)
              </label>
              <input
                type="number"
                step="0.01"
                min="0"
                value={draft.metaLibreSemanal}
                onChange={(e) => setDraft({ ...draft, metaLibreSemanal: Number(e.target.value) })}
                className="w-full text-xs font-mono font-bold px-3 py-2 rounded-xl border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1">
                Tope gastos semanal (USD)
              </label>
              <input
                type="number"
                step="0.01"
                min="0"
                value={draft.topeGastosSemanal}
                onChange={(e) => setDraft({ ...draft, topeGastosSemanal: Number(e.target.value) })}
                className="w-full text-xs font-mono font-bold px-3 py-2 rounded-xl border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1">
                Reserva fijos / alquiler (USD/sem)
              </label>
              <input
                type="number"
                step="0.01"
                min="0"
                value={draft.reservaFijosSemanal}
                onChange={(e) => setDraft({ ...draft, reservaFijosSemanal: Number(e.target.value) })}
                className="w-full text-xs font-mono font-bold px-3 py-2 rounded-xl border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1">
                Días operativos / semana
              </label>
              <input
                type="number"
                step="1"
                min="1"
                max="7"
                value={draft.diasSemana}
                onChange={(e) => setDraft({ ...draft, diasSemana: Number(e.target.value) })}
                className="w-full text-xs font-mono font-bold px-3 py-2 rounded-xl border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11px] text-slate-500">
              Se guarda en este equipo. Meta diaria bruta resultante:{' '}
              <b className="text-slate-800">
                {usd(
                  (Math.max(0, draft.metaLibreSemanal || 0) + Math.max(0, draft.topeGastosSemanal || 0)) /
                    Math.max(1, Math.min(7, Math.round(draft.diasSemana || 7)))
                )}
              </b>
              /día
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={restaurarMetas}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-xs font-semibold cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Restaurar
              </button>
              <button
                type="button"
                onClick={() => setShowConfig(false)}
                className="px-3 py-1.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-slate-600 text-xs font-semibold cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                className="px-4 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm cursor-pointer"
              >
                Guardar metas
              </button>
            </div>
          </div>
        </form>
      )}

      {/* Contenido principal */}
      {expanded && (
        <div className="p-4 sm:p-5 space-y-4">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {/* Tarjeta 1: Meta de Hoy y Ventas Necesarias */}
            <div className="rounded-2xl border border-slate-200 bg-slate-50/70 p-4 flex flex-col justify-between gap-3">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-bold uppercase tracking-wide text-slate-500 flex items-center gap-1.5">
                    <Target className="w-3.5 h-3.5 text-blue-600" />
                    Meta de Hoy ({fechaCorta(resumen.hoy)})
                  </span>
                  <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${badgeDia.cls}`}>
                    {resumen.porcentajeMetaHoy.toFixed(0)}%
                  </span>
                </div>

                <div className="mt-2 flex items-baseline gap-2 flex-wrap">
                  <span className="text-2xl font-black font-mono text-slate-900">
                    {usd(resumen.gananciaBrutaHoy)}
                  </span>
                  <span className="text-xs font-semibold text-slate-500">
                    / {usd(resumen.metaBrutaDiaria)} brutos
                  </span>
                </div>

                <p className="text-[11px] text-slate-600 mt-1">
                  Detal: <b className="text-slate-900">+{usd(resumen.gananciaDetalHoy)}</b> · Mayor:{' '}
                  <b className="text-slate-900">+{usd(resumen.gananciaMayorHoy)}</b> · Vol:{' '}
                  <b className="text-slate-900">{usd(resumen.volumenHoy, 0)}</b>
                </p>

                <div className="mt-2.5 h-2.5 w-full rounded-full bg-slate-200 overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${BARRA_COLOR[resumen.semaforoHoy]}`}
                    style={{ width: `${pctDiaBar}%` }}
                  />
                </div>
              </div>

              {resumen.faltaGananciaHoy > 0 ? (
                <div className="rounded-xl border border-blue-200 bg-blue-50/80 p-2.5 text-[11px] text-blue-900 leading-relaxed">
                  Te faltan <b>{usd(resumen.faltaGananciaHoy)}</b> hoy → vende{' '}
                  <b>{usd(resumen.faltaVenderSoloMayorUsd, 0)}</b> en Mayor{' '}
                  <span className="opacity-80">
                    ({resumen.margenes.mayorPct}%{resumen.margenes.mayorEsEstimado ? ' est.' : ''})
                  </span>{' '}
                  o <b>{usd(resumen.faltaVenderSoloDetalUsd, 0)}</b> en Detal{' '}
                  <span className="opacity-80">
                    ({resumen.margenes.detalPct}%{resumen.margenes.detalEsEstimado ? ' est.' : ''})
                  </span>
                  .
                </div>
              ) : (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-2.5 text-[11px] font-bold text-emerald-800 flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>¡Meta diaria cumplida! Todo lo extra suma directo a tu rescate.</span>
                </div>
              )}
            </div>

            {/* Tarjeta 2: Alcancía — Cuánto Guardar Hoy */}
            <div className="rounded-2xl bg-slate-900 text-white p-4 border border-slate-800 shadow-sm flex flex-col justify-between gap-3">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-bold uppercase tracking-wide text-slate-400 flex items-center gap-1.5">
                    <PiggyBank className="w-3.5 h-3.5 text-emerald-400" />
                    Cuánto Guardar Hoy
                  </span>
                  <span className="text-[10px] font-bold uppercase text-emerald-300 bg-emerald-500/15 border border-emerald-400/30 px-2 py-0.5 rounded-full">
                    Alcancía
                  </span>
                </div>

                <div
                  className={`text-3xl font-black font-mono mt-2 ${
                    resumen.totalGuardarHoy > 0 ? 'text-emerald-400' : 'text-amber-300'
                  }`}
                >
                  {usd(resumen.totalGuardarHoy)} USD
                </div>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Ganancia bruta ({usd(resumen.gananciaBrutaHoy)}) − Gastos op. hoy ({usd(resumen.gastosOperativosHoy)})
                </p>

                <div className="mt-3 grid grid-cols-2 gap-2 text-xs">
                  <div className="rounded-xl bg-slate-800/90 border border-slate-700/80 p-2.5">
                    <span className="block text-[10px] text-slate-400 uppercase font-semibold">
                      Alquiler / Fijos
                    </span>
                    <span className="font-mono font-black text-white text-sm">
                      {usd(resumen.apartarFijosHoy)}
                    </span>
                    <span className="block text-[10px] text-slate-400">
                      meta {usd(resumen.reservaFijosDiaria)}/día
                    </span>
                  </div>
                  <div className="rounded-xl bg-slate-800/90 border border-slate-700/80 p-2.5">
                    <span className="block text-[10px] text-slate-400 uppercase font-semibold">
                      Bote Deudas
                    </span>
                    <span className="font-mono font-black text-emerald-400 text-sm">
                      {usd(resumen.apartarDeudasHoy)}
                    </span>
                    <span className="block text-[10px] text-slate-400">
                      meta {usd(resumen.metaGuardarDeudasDiaria)}/día
                    </span>
                  </div>
                </div>
              </div>

              {resumen.netoOperativoHoy <= 0 && (
                <div className="rounded-xl bg-amber-500/15 border border-amber-400/40 px-2.5 py-2 text-[11px] text-amber-200 flex items-start gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>Hoy no quedó ganancia libre para apartar; NO toques plata de proveedores.</span>
                </div>
              )}

              <div className="pt-2 border-t border-slate-800 flex items-center justify-between gap-2 text-[11px]">
                <span className="text-slate-400 flex items-center gap-1 min-w-0 truncate">
                  <ShieldAlert className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                  <span className="truncate">
                    Proveedores intocable:{' '}
                    <b className="text-white font-mono">{usd(resumen.capitalProveedoresIntocable)}</b>
                  </span>
                </span>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate('suppliers')}
                    className="text-emerald-400 hover:text-emerald-300 font-bold shrink-0 cursor-pointer"
                  >
                    Ver →
                  </button>
                )}
              </div>
            </div>

            {/* Tarjeta 3: Semáforo de Gastos y Bote Semanal */}
            <div className="rounded-2xl border border-slate-200 bg-slate-50/70 p-4 flex flex-col justify-between gap-3">
              <div className="space-y-3">
                {/* Gastos operativos vs tope */}
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold uppercase tracking-wide text-slate-500">
                      Gastos Operativos Sem.
                    </span>
                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${badgeGasto.cls}`}>
                      {resumen.porcentajeTopeGasto.toFixed(0)}% del tope
                    </span>
                  </div>
                  <div className="mt-1 flex items-baseline gap-2 flex-wrap">
                    <span
                      className={`text-xl font-black font-mono ${
                        resumen.semaforoGastos === 'rojo' ? 'text-rose-600' : 'text-slate-900'
                      }`}
                    >
                      {usd(resumen.gastosOperativosSemana)}
                    </span>
                    <span className="text-xs font-semibold text-slate-500">
                      / {usd(resumen.config.topeGastosSemanal)}
                    </span>
                  </div>
                  <div className="mt-1.5 h-2.5 w-full rounded-full bg-slate-200 overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${BARRA_COLOR[resumen.semaforoGastos]}`}
                      style={{ width: `${pctGastoBar}%` }}
                    />
                  </div>
                  <p className="text-[10px] text-slate-500 mt-1">
                    Hoy: {usd(resumen.gastosOperativosHoy)} (tope {usd(resumen.topeGastoDiario)}/día)
                  </p>
                </div>

                {/* Bote libre semanal */}
                <div className="pt-2.5 border-t border-slate-200">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-bold text-slate-600 flex items-center gap-1">
                      <TrendingUp className="w-3.5 h-3.5 text-emerald-600" />
                      Bote Libre Semana
                    </span>
                    <span className="font-mono font-bold text-slate-900">
                      {usd(resumen.libreSemana)} / {usd(resumen.config.metaLibreSemanal, 0)}
                    </span>
                  </div>
                  <div className="mt-1.5 h-2 w-full rounded-full bg-slate-200 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-emerald-500 transition-all duration-300"
                      style={{ width: `${pctSemanaBar}%` }}
                    />
                  </div>
                  <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-600">
                    <span>Abonado a bancos esta sem.:</span>
                    <b className="font-mono text-indigo-700">{usd(resumen.pagosDeudaSemana)}</b>
                  </div>
                </div>
              </div>

              {/* Alertas */}
              <div className="space-y-1.5">
                {resumen.excesoGastoSemana > 0 && (
                  <div className="rounded-xl border border-rose-200 bg-rose-50 px-2.5 py-2 text-[11px] font-bold text-rose-700 flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>
                      Excediste el tope semanal en {usd(resumen.excesoGastoSemana)}: riesgo de morder capital de proveedores.
                    </span>
                  </div>
                )}
                {resumen.fugaAparteSemana > 0 && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] font-semibold text-amber-800 flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>Fuga en Dinero Aparte esta semana: −{usd(resumen.fugaAparteSemana)}.</span>
                  </div>
                )}
                {resumen.excesoGastoSemana <= 0 && resumen.fugaAparteSemana <= 0 && (
                  <div className="rounded-xl border border-emerald-200 bg-emerald-50/80 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-700 flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                    <span>Gastos bajo control esta semana (sin fuga en Aparte).</span>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Franja inferior: Próximas Cuotas Bancarias Prioritarias */}
          {resumen.cuotasPrioritarias.length > 0 && (
            <div className="rounded-2xl border border-slate-200 bg-slate-50/60 p-3.5 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5 uppercase tracking-wide">
                  <CreditCard className="w-4 h-4 text-rose-600" />
                  Próximas Cuotas Bancarias Prioritarias
                </span>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate('prestamos')}
                    className="text-[11px] font-bold text-blue-600 hover:underline cursor-pointer"
                  >
                    Ver todos los préstamos →
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                {resumen.cuotasPrioritarias.map((c) => {
                  const esVencida = c.estado === 'vencida';
                  const esPorVencer = c.estado === 'por_vencer';
                  const cuentaNombre = c.accountId ? accountNames.get(c.accountId) : '';
                  return (
                    <div
                      key={c.id}
                      onClick={() => onNavigate && onNavigate('prestamos')}
                      className={`rounded-xl border p-3 transition ${
                        onNavigate ? 'cursor-pointer hover:brightness-95' : ''
                      } ${
                        esVencida
                          ? 'bg-rose-50/80 border-rose-200'
                          : esPorVencer
                          ? 'bg-amber-50/80 border-amber-200'
                          : 'bg-white border-slate-200'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-1.5">
                        <span className="text-xs font-bold text-slate-900 leading-tight line-clamp-1" title={c.name}>
                          {c.name}
                        </span>
                        {c.tasaAnual ? (
                          <span className="text-[10px] font-mono font-bold text-slate-500 shrink-0">
                            {c.tasaAnual}%
                          </span>
                        ) : null}
                      </div>

                      <div className="mt-1 flex items-baseline justify-between gap-1">
                        <span className="text-sm font-black font-mono text-slate-900">
                          {c.currency} {formatCurrency(c.cuota, 2)}
                        </span>
                        <span
                          className={`text-[10px] font-bold ${
                            esVencida ? 'text-rose-700' : esPorVencer ? 'text-amber-700' : 'text-slate-500'
                          }`}
                        >
                          {esVencida
                            ? c.atrasadasCount > 1
                              ? `${c.atrasadasCount} cuotas vencidas`
                              : `Venció ${c.vence || ''}`
                            : `Vence ${c.vence || ''}`}
                        </span>
                      </div>

                      {esVencida && cuentaNombre && (
                        <div className="mt-1.5 text-[10px] font-bold text-amber-800 bg-amber-100/90 border border-amber-200 rounded-lg px-2 py-1 leading-tight">
                          ⚠ No meter giro en {cuentaNombre}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

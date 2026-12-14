'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { Account, AppMode, Currency, Prestamo, PrestamoMovTipo, PrestamoTipo } from '@/types';
import { StorageService } from '@/lib/storage';
import { CurrencyService } from '@/lib/currencies';
import { RatesService } from '@/lib/rates-service';
import { formatCurrency, formatInputNumber, parseFormattedNumber } from '@/lib/formatters';
import { localDateStr } from '@/lib/dates';
import { isDarkFor } from '@/lib/theme';
import {
  TIPOS_PRESTAMO,
  tipoLabel,
  saldoPrestamo,
  cuotaDelMes,
  cuotasPagadas,
  cuotasRestantes,
  totalesPorMoneda,
  EstadoCuota,
} from '@/lib/prestamos';
import { SearchableSelect } from '@/components/SearchableSelect';
import { Landmark, Car, CreditCard, HandCoins, Plus, X, Edit2, Trash2, AlertCircle, CheckCircle2, Clock, History, ArrowDownCircle, ArrowUpCircle } from 'lucide-react';

interface Props {
  accounts: Account[];
  appMode: AppMode;
  dataVersion?: unknown;
  onDataChange: () => void;
}

const fmt = (n: number) => formatCurrency(n, 2);
const USD_LIKE = ['USD', 'USDT'];

const formVacio = {
  id: '',
  name: '',
  tipo: 'carro' as PrestamoTipo,
  acreedor: '',
  currency: 'USD' as Currency,
  saldo_inicial: '',
  fecha_inicio: '',
  cuota: '',
  dia_pago: '',
  total_cuotas: '',
  cuotas_pagadas_antes: '',
  tasa_anual: '',
  limite: '',
  account_id: '',
  notes: '',
};

const movVacio = {
  date: '',
  account_id: '',
  total: '', // pago: total que sale de la cuenta; desembolso: lo que entra
  interes: '', // pago: parte que son intereses (moneda de la cuenta)
  capital: '', // en moneda del crédito (solo si la cuenta es de otra moneda, o en cargos)
  tasa: '', // moneda de la cuenta por 1 USD (para pasar los intereses a USD)
  es_cuota: true,
  cargo_tipo: 'consumo' as 'consumo' | 'interes',
  notes: '',
};

function IconoTipo({ tipo, className }: { tipo: PrestamoTipo; className?: string }) {
  if (tipo === 'carro') return <Car className={className} />;
  if (tipo === 'tdc') return <CreditCard className={className} />;
  if (tipo === 'banco') return <Landmark className={className} />;
  return <HandCoins className={className} />;
}

const tasaPorDefecto = (cur: string): string => {
  if (USD_LIKE.includes(cur)) return '1';
  const r = RatesService.getCachedRates().find((x) => x.codigo === cur);
  return r?.tasaEnvio ? String(r.tasaEnvio) : '';
};

export function PrestamosView({ accounts, appMode, dataVersion, onDataChange }: Props) {
  const isDark = isDarkFor(appMode);
  const hoy = localDateStr();
  const mes = hoy.slice(0, 7);
  const [prestamos, setPrestamos] = useState<Prestamo[]>([]);
  const [form, setForm] = useState(formVacio);
  const [formAbierto, setFormAbierto] = useState(false);
  const [movPara, setMovPara] = useState<{ prestamo: Prestamo; tipo: PrestamoMovTipo } | null>(null);
  const [mov, setMov] = useState(movVacio);
  const [historial, setHistorial] = useState<string | null>(null);
  const [verSaldados, setVerSaldados] = useState(false);

  const recargar = () => setPrestamos(StorageService.getPrestamos(appMode));
  useEffect(recargar, [appMode, accounts, dataVersion]);

  const cuentaDe = (id?: string) => accounts.find((a) => a.id === id);
  const activas = accounts.filter((a) => a.is_active !== false);

  const filas = useMemo(
    () =>
      prestamos
        .map((p) => ({ p, saldo: saldoPrestamo(p), cuota: cuotaDelMes(p, mes, hoy) }))
        .sort((a, b) => {
          const orden: Record<EstadoCuota, number> = { vencida: 0, por_vencer: 1, pendiente: 2, sin_cuota: 3, pagada: 4, saldado: 5 };
          return orden[a.cuota.estado] - orden[b.cuota.estado] || (a.cuota.vence || '').localeCompare(b.cuota.vence || '') || a.p.name.localeCompare(b.p.name);
        }),
    [prestamos, mes, hoy]
  );
  const visibles = filas.filter((f) => verSaldados || f.cuota.estado !== 'saldado');
  const saldados = filas.length - filas.filter((f) => f.cuota.estado !== 'saldado').length;
  const totales = totalesPorMoneda(prestamos);
  const vencidas = filas.filter((f) => f.cuota.estado === 'vencida');
  const porVencer = filas.filter((f) => f.cuota.estado === 'por_vencer');
  const cuotasMes = filas.filter((f) => ['vencida', 'por_vencer', 'pendiente'].includes(f.cuota.estado));
  const cuotasMesPorMoneda = cuotasMes.reduce<Record<string, number>>((acc, f) => {
    acc[f.p.currency] = (acc[f.p.currency] || 0) + (f.p.cuota || 0);
    return acc;
  }, {});

  // ── Crear / editar crédito ──
  const abrirNuevo = () => {
    setForm({ ...formVacio, fecha_inicio: hoy });
    setFormAbierto(true);
  };

  const abrirEditar = (p: Prestamo) => {
    setForm({
      id: p.id,
      name: p.name,
      tipo: p.tipo,
      acreedor: p.acreedor || '',
      currency: p.currency,
      saldo_inicial: formatInputNumber(String(p.saldo_inicial)),
      fecha_inicio: p.fecha_inicio || '',
      cuota: p.cuota ? formatInputNumber(String(p.cuota)) : '',
      dia_pago: p.dia_pago ? String(p.dia_pago) : '',
      total_cuotas: p.total_cuotas ? String(p.total_cuotas) : '',
      cuotas_pagadas_antes: p.cuotas_pagadas_antes ? String(p.cuotas_pagadas_antes) : '',
      tasa_anual: p.tasa_anual ? String(p.tasa_anual) : '',
      limite: p.limite ? formatInputNumber(String(p.limite)) : '',
      account_id: p.account_id || '',
      notes: p.notes || '',
    });
    setFormAbierto(true);
    if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const guardar = (e: React.FormEvent) => {
    e.preventDefault();
    const saldo = parseFormattedNumber(form.saldo_inicial);
    const dia = form.dia_pago ? parseInt(form.dia_pago, 10) : undefined;
    if (!form.name.trim()) return alert('Escribe un nombre para el crédito (ej. Crédito carro Toyota).');
    if (!(saldo >= 0)) return alert('Escribe cuánto debes hoy (puede ser 0 en una tarjeta sin uso).');
    if (dia !== undefined && !(dia >= 1 && dia <= 31)) return alert('El día de pago debe estar entre 1 y 31.');
    const prev = prestamos.find((p) => p.id === form.id);
    const num = (v: string) => (v ? parseFormattedNumber(v) || undefined : undefined);
    StorageService.savePrestamo(
      {
        id: form.id || undefined,
        name: form.name.trim().toUpperCase(),
        tipo: form.tipo,
        acreedor: form.acreedor.trim() || undefined,
        currency: form.currency,
        saldo_inicial: saldo,
        fecha_inicio: form.fecha_inicio || hoy,
        cuota: num(form.cuota),
        dia_pago: dia,
        total_cuotas: form.total_cuotas ? parseInt(form.total_cuotas, 10) || undefined : undefined,
        cuotas_pagadas_antes: form.cuotas_pagadas_antes ? parseInt(form.cuotas_pagadas_antes, 10) || undefined : undefined,
        tasa_anual: num(form.tasa_anual),
        limite: num(form.limite),
        account_id: form.account_id || undefined,
        notes: form.notes.trim() || undefined,
        is_active: prev ? prev.is_active : true,
      },
      appMode
    );
    setFormAbierto(false);
    recargar();
    onDataChange();
  };

  const borrar = (p: Prestamo) => {
    if (!confirm(`¿Eliminar el crédito "${p.name}"?`)) return;
    if (!StorageService.deletePrestamo(p.id, appMode)) {
      alert('Este crédito tiene pagos o desembolsos que movieron cuentas. Anúlalos primero desde "Historial" para que los saldos de las cuentas queden bien.');
      return;
    }
    recargar();
    onDataChange();
  };

  // ── Pagos, cargos y desembolsos ──
  const abrirMov = (p: Prestamo, tipo: PrestamoMovTipo) => {
    const cuenta = p.account_id || '';
    const cur = cuentaDe(cuenta)?.currency || p.currency;
    setMov({
      ...movVacio,
      date: hoy,
      account_id: tipo === 'cargo' ? '' : cuenta,
      total: tipo === 'pago' && p.cuota && cur === p.currency ? formatInputNumber(String(p.cuota)) : '',
      tasa: tasaPorDefecto(cur),
      es_cuota: !!p.cuota,
      cargo_tipo: 'consumo',
    });
    setMovPara({ prestamo: p, tipo });
  };

  const movCuenta = cuentaDe(mov.account_id);
  const mismaMoneda = !movCuenta || movCuenta.currency === movPara?.prestamo.currency;
  const totalNum = parseFormattedNumber(mov.total);
  const interesNum = parseFormattedNumber(mov.interes);
  const capitalCalc =
    movPara?.tipo === 'cargo' || !mismaMoneda
      ? parseFormattedNumber(mov.capital)
      : movPara?.tipo === 'pago'
      ? Math.max(0, totalNum - interesNum)
      : totalNum;
  const tasaNum = parseFloat(mov.tasa) || 0;
  const aUsd = (monto: number, cur?: string) => {
    if (!cur || USD_LIKE.includes(cur)) return monto;
    if (!(tasaNum > 0)) return 0;
    return cur === 'EUR' ? monto * tasaNum : monto / tasaNum;
  };

  const guardarMov = (e: React.FormEvent) => {
    e.preventDefault();
    if (!movPara) return;
    const { prestamo, tipo } = movPara;
    if (!mov.date) return alert('Elige la fecha.');
    if (tipo !== 'cargo') {
      if (!mov.account_id) return alert(tipo === 'pago' ? 'Elige la cuenta de donde sale el pago.' : 'Elige la cuenta donde entró el dinero.');
      if (!(totalNum > 0)) return alert(tipo === 'pago' ? 'Escribe cuánto pagaste en total.' : 'Escribe cuánto entró a la cuenta.');
      if (tipo === 'pago' && interesNum > totalNum) return alert('Los intereses no pueden ser más que el total pagado.');
      if (tipo === 'pago' && interesNum > 0 && !USD_LIKE.includes(movCuenta?.currency || '') && !(tasaNum > 0))
        return alert('Escribe la tasa del día para pasar los intereses a dólares.');
    }
    if (!(capitalCalc > 0) && !(tipo === 'pago' && interesNum > 0))
      return alert(tipo === 'pago' ? `Escribe cuánto bajó la deuda en ${prestamo.currency}.` : `Escribe el monto en ${prestamo.currency}.`);
    const capitalPago = tipo === 'pago' && mismaMoneda ? totalNum - interesNum : capitalCalc;
    try {
      StorageService.addPrestamoMovimiento(
        prestamo.id,
        {
          date: mov.date,
          tipo,
          capital: Number(capitalPago.toFixed(2)),
          account_id: tipo === 'cargo' ? undefined : mov.account_id,
          monto_cuenta: tipo === 'pago' ? Number((totalNum - interesNum).toFixed(4)) : tipo === 'desembolso' ? totalNum : undefined,
          interes_cuenta: tipo === 'pago' && interesNum > 0 ? interesNum : undefined,
          interes_usd: tipo === 'pago' && interesNum > 0 ? Number(aUsd(interesNum, movCuenta?.currency).toFixed(2)) : undefined,
          cargo_tipo: tipo === 'cargo' ? mov.cargo_tipo : undefined,
          es_cuota: tipo === 'pago' ? mov.es_cuota : undefined,
          notes: mov.notes.trim() || undefined,
        },
        appMode
      );
    } catch (err) {
      if ((err as Error)?.name !== 'DiaCerradoError') alert('No se pudo guardar: ' + (err as Error)?.message);
      return;
    }
    setMovPara(null);
    recargar();
    onDataChange();
  };

  const anular = async (p: Prestamo, movId: string) => {
    const mv = p.movimientos.find((x) => x.id === movId);
    if (!mv) return;
    const msg =
      mv.tipo === 'pago'
        ? '¿Anular este pago? El dinero vuelve a la cuenta, la deuda sube otra vez y se borra el gasto de intereses.'
        : mv.tipo === 'desembolso'
        ? '¿Anular este desembolso? Se saca el dinero de la cuenta y la deuda baja.'
        : '¿Anular este cargo? La deuda baja.';
    if (!confirm(msg)) return;
    try {
      await StorageService.anularPrestamoMovimiento(p.id, movId, appMode);
    } catch (err) {
      if ((err as Error)?.name !== 'DiaCerradoError') alert('No se pudo anular: ' + (err as Error)?.message);
      return;
    }
    recargar();
    onDataChange();
  };

  // ── Estilos ──
  const card = `p-5 rounded-2xl border shadow-sm ${isDark ? 'bg-slate-900/90 border-slate-700/80 text-white' : 'bg-white border-slate-200 text-slate-900'}`;
  const input = `w-full text-xs rounded-xl px-3 py-2 border font-semibold focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
    isDark ? 'bg-slate-800 border-slate-700 text-white' : 'bg-white border-slate-300 text-slate-900'
  }`;
  const muted = isDark ? 'text-slate-400' : 'text-slate-500';
  const label = 'block text-xs font-bold mb-1';

  const opcionesCuenta = (cur: string) => {
    const iguales = activas.filter((a) => a.currency === cur);
    const otras = activas.filter((a) => a.currency !== cur);
    return (
      <>
        {iguales.length > 0 && (
          <optgroup label={`Cuentas en ${cur}`}>
            {iguales.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} ({a.bank_name}) - Saldo: {fmt(a.current_balance)}
              </option>
            ))}
          </optgroup>
        )}
        {otras.length > 0 && (
          <optgroup label="Otras monedas">
            {otras.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} ({a.bank_name}) - {a.currency} {fmt(a.current_balance)}
              </option>
            ))}
          </optgroup>
        )}
      </>
    );
  };

  const badgeCuota = (estado: EstadoCuota, vence?: string) => {
    const map: Record<EstadoCuota, { cls: string; icon: React.ReactNode; txt: string } | null> = {
      vencida: { cls: 'bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300', icon: <AlertCircle className="w-3 h-3" />, txt: `Cuota vencida (${vence})` },
      por_vencer: { cls: 'bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300', icon: <Clock className="w-3 h-3" />, txt: `Vence el ${vence}` },
      pendiente: { cls: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300', icon: <Clock className="w-3 h-3" />, txt: `Cuota del mes: ${vence}` },
      pagada: { cls: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300', icon: <CheckCircle2 className="w-3 h-3" />, txt: 'Cuota del mes pagada' },
      saldado: { cls: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300', icon: <CheckCircle2 className="w-3 h-3" />, txt: 'Pagado completo' },
      sin_cuota: null,
    };
    const b = map[estado];
    if (!b) return null;
    return (
      <span className={`inline-flex items-center gap-1 px-2 py-1 rounded-full text-[10px] font-bold whitespace-nowrap ${b.cls}`}>
        {b.icon}
        {b.txt}
      </span>
    );
  };

  return (
    <div className="space-y-6">
      {/* Encabezado y totales */}
      <div className={`${card} space-y-4`}>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center space-x-2.5">
            <CreditCard className="w-6 h-6 text-indigo-500" />
            <div>
              <h2 className="text-base font-bold">Préstamos y Tarjetas de crédito</h2>
              <p className={`text-xs ${muted}`}>Lo que debes: créditos de carro, préstamos de banco y tarjetas de crédito</p>
            </div>
          </div>
          <button
            type="button"
            onClick={abrirNuevo}
            className="inline-flex items-center justify-center gap-1 px-3.5 py-2 rounded-xl text-xs font-bold bg-indigo-600 hover:bg-indigo-700 text-white whitespace-nowrap cursor-pointer"
          >
            <Plus className="w-4 h-4" /> Nuevo crédito o tarjeta
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className={`p-3 rounded-xl border ${isDark ? 'bg-slate-800/80 border-slate-700' : 'bg-rose-50/60 border-rose-100'}`}>
            <span className="text-[11px] font-bold uppercase text-rose-600 dark:text-rose-400 block">Total que debes</span>
            <div className="text-sm font-black font-mono">
              {Object.keys(totales).length === 0
                ? 'Nada'
                : Object.entries(totales)
                    .map(([cur, monto]) => `${cur} ${fmt(monto)}`)
                    .join(' · ')}
            </div>
            <span className={`text-[10px] ${muted}`}>{filas.length - saldados} créditos con saldo</span>
          </div>
          <div className={`p-3 rounded-xl border ${isDark ? 'bg-slate-800/80 border-slate-700' : 'bg-amber-50/60 border-amber-100'}`}>
            <span className="text-[11px] font-bold uppercase text-amber-600 dark:text-amber-400 block">Cuotas por pagar este mes</span>
            <div className="text-sm font-black font-mono">
              {cuotasMes.length === 0
                ? 'Ninguna'
                : Object.entries(cuotasMesPorMoneda)
                    .map(([cur, monto]) => `${cur} ${fmt(monto)}`)
                    .join(' · ')}
            </div>
            <span className={`text-[10px] ${muted}`}>{cuotasMes.length} pendientes</span>
          </div>
          <div className={`p-3 rounded-xl border ${isDark ? 'bg-slate-800/80 border-slate-700' : 'bg-slate-50 border-slate-200'}`}>
            <span className="text-[11px] font-bold uppercase text-rose-600 dark:text-rose-400 block">Vencidas</span>
            <div className="text-lg font-black font-mono">{vencidas.length}</div>
            <span className={`text-[10px] ${muted}`}>{porVencer.length} vencen en los próximos 5 días</span>
          </div>
        </div>

        {(vencidas.length > 0 || porVencer.length > 0) && (
          <div className="space-y-1.5">
            {vencidas.map((f) => (
              <div key={f.p.id} className="flex items-center gap-2 p-2.5 rounded-xl text-xs font-semibold bg-rose-50 text-rose-700 border border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-900">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span className="flex-1">
                  La cuota de <b>{f.p.name}</b> venció el {f.cuota.vence} ({f.p.currency} {fmt(f.p.cuota || 0)}).
                </span>
                <button type="button" onClick={() => abrirMov(f.p, 'pago')} className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-bold cursor-pointer">
                  Pagar
                </button>
              </div>
            ))}
            {porVencer.map((f) => (
              <div key={f.p.id} className="flex items-center gap-2 p-2.5 rounded-xl text-xs font-semibold bg-amber-50 text-amber-800 border border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900">
                <Clock className="w-4 h-4 shrink-0" />
                <span className="flex-1">
                  La cuota de <b>{f.p.name}</b> vence el {f.cuota.vence} ({f.p.currency} {fmt(f.p.cuota || 0)}).
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Formulario de crédito */}
      {formAbierto && (
        <form onSubmit={guardar} className={`${card} space-y-3`}>
          <div className="flex items-center justify-between">
            <span className="text-sm font-bold">{form.id ? 'Editar crédito' : 'Nuevo crédito o tarjeta'}</span>
            <button type="button" onClick={() => setFormAbierto(false)} className="p-1 rounded-lg hover:bg-slate-200/60 dark:hover:bg-slate-700 cursor-pointer">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="sm:col-span-2">
              <label className={label}>Nombre *</label>
              <input type="text" placeholder="Ej. Crédito carro Toyota, TDC Mercantil" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className={input} />
            </div>
            <div>
              <label className={label}>Tipo *</label>
              <SearchableSelect value={form.tipo} onChange={(e) => setForm({ ...form, tipo: e.target.value as PrestamoTipo })} className={input}>
                {TIPOS_PRESTAMO.map((t) => (
                  <option key={t.key} value={t.key}>
                    {t.label}
                  </option>
                ))}
              </SearchableSelect>
            </div>
            <div>
              <label className={label}>Banco o a quién le debes</label>
              <input type="text" placeholder="Ej. Banesco, concesionario" value={form.acreedor} onChange={(e) => setForm({ ...form, acreedor: e.target.value })} className={input} />
            </div>
            <div>
              <label className={label}>Moneda *</label>
              <SearchableSelect value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value as Currency })} className={input} disabled={!!form.id && (prestamos.find((p) => p.id === form.id)?.movimientos.length || 0) > 0}>
                {CurrencyService.getCurrencies().map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.code} - {c.name}
                  </option>
                ))}
              </SearchableSelect>
            </div>
            <div>
              <label className={label}>{form.id ? 'Deuda al anotarlo *' : '¿Cuánto debes hoy? *'}</label>
              <input type="text" inputMode="decimal" placeholder="0.00" value={form.saldo_inicial} onChange={(e) => setForm({ ...form, saldo_inicial: formatInputNumber(e.target.value) })} className={`${input} font-mono`} />
            </div>
            <div>
              <label className={label}>Fecha</label>
              <input type="date" value={form.fecha_inicio} onChange={(e) => setForm({ ...form, fecha_inicio: e.target.value })} className={input} />
            </div>
            <div>
              <label className={label}>{form.tipo === 'tdc' ? 'Pago mínimo / cuota' : 'Cuota mensual'}</label>
              <input type="text" inputMode="decimal" placeholder="0.00" value={form.cuota} onChange={(e) => setForm({ ...form, cuota: formatInputNumber(e.target.value) })} className={`${input} font-mono`} />
            </div>
            <div>
              <label className={label}>Día de pago (1-31)</label>
              <input type="number" min={1} max={31} value={form.dia_pago} onChange={(e) => setForm({ ...form, dia_pago: e.target.value })} className={input} />
            </div>
            {form.tipo === 'tdc' ? (
              <div>
                <label className={label}>Límite de la tarjeta</label>
                <input type="text" inputMode="decimal" placeholder="0.00" value={form.limite} onChange={(e) => setForm({ ...form, limite: formatInputNumber(e.target.value) })} className={`${input} font-mono`} />
              </div>
            ) : (
              <>
                <div>
                  <label className={label}>Total de cuotas</label>
                  <input type="number" min={0} placeholder="Ej. 36" value={form.total_cuotas} onChange={(e) => setForm({ ...form, total_cuotas: e.target.value })} className={input} />
                </div>
                <div>
                  <label className={label}>Cuotas ya pagadas antes</label>
                  <input type="number" min={0} placeholder="Ej. 10" value={form.cuotas_pagadas_antes} onChange={(e) => setForm({ ...form, cuotas_pagadas_antes: e.target.value })} className={input} />
                </div>
              </>
            )}
            <div>
              <label className={label}>Interés anual (%)</label>
              <input type="text" inputMode="decimal" placeholder="Ej. 18" value={form.tasa_anual} onChange={(e) => setForm({ ...form, tasa_anual: formatInputNumber(e.target.value) })} className={input} />
            </div>
            <div className="sm:col-span-2">
              <label className={label}>Cuenta de donde pagas normalmente</label>
              <SearchableSelect value={form.account_id} onChange={(e) => setForm({ ...form, account_id: e.target.value })} className={input}>
                <option value="">Elegir al pagar</option>
                {opcionesCuenta(form.currency)}
              </SearchableSelect>
            </div>
            <div className="sm:col-span-2">
              <label className={label}>Notas</label>
              <input type="text" placeholder="Ej. placa del carro, número de préstamo…" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} className={input} />
            </div>
          </div>
          <p className={`text-[11px] ${muted}`}>
            Si el banco te depositó el préstamo hoy en una de tus cuentas, pon 0 en &quot;¿Cuánto debes hoy?&quot; y después usa &quot;Recibí el dinero&quot; para que entre a la cuenta.
          </p>
          <div className="flex justify-end">
            <button type="submit" className="px-4 py-2 rounded-xl text-xs font-bold bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer">
              Guardar
            </button>
          </div>
        </form>
      )}

      {/* Lista de créditos */}
      {filas.length === 0 ? (
        <div className={`${card} text-center text-xs text-slate-400 italic p-10`}>
          Todavía no tienes créditos anotados. Usa &quot;Nuevo crédito o tarjeta&quot; para anotar el crédito del carro, un préstamo del banco o una tarjeta de crédito.
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {visibles.map(({ p, saldo, cuota }) => {
            const restantes = cuotasRestantes(p);
            const pagadas = cuotasPagadas(p);
            const disponible = p.tipo === 'tdc' && p.limite ? p.limite - saldo : null;
            const cta = cuentaDe(p.account_id);
            const pct = p.total_cuotas ? Math.min(100, (pagadas / p.total_cuotas) * 100) : p.tipo === 'tdc' && p.limite ? Math.min(100, (saldo / p.limite) * 100) : null;
            const abierto = historial === p.id;
            return (
              <div key={p.id} className={`${card} space-y-3`}>
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <div className="p-2 rounded-xl bg-indigo-100 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-300">
                      <IconoTipo tipo={p.tipo} className="w-5 h-5" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-bold truncate">{p.name}</div>
                      <div className={`text-[11px] ${muted}`}>
                        {tipoLabel(p.tipo)}
                        {p.acreedor ? ` · ${p.acreedor}` : ''}
                        {p.tasa_anual ? ` · ${p.tasa_anual}% anual` : ''}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <button type="button" onClick={() => abrirEditar(p)} title="Editar" className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-200/60 dark:hover:bg-slate-700 cursor-pointer">
                      <Edit2 className="w-3.5 h-3.5" />
                    </button>
                    <button type="button" onClick={() => borrar(p)} title="Eliminar" className="p-1.5 rounded-lg text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                <div className="flex items-end justify-between gap-2">
                  <div>
                    <span className={`text-[10px] font-bold uppercase ${muted}`}>Debes</span>
                    <div className={`text-xl font-black font-mono ${saldo > 0.005 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                      {p.currency} {fmt(saldo)}
                    </div>
                  </div>
                  {badgeCuota(cuota.estado, cuota.vence)}
                </div>

                <div className={`grid grid-cols-2 gap-2 text-[11px] ${muted}`}>
                  {p.cuota ? (
                    <div>
                      {p.tipo === 'tdc' ? 'Pago mínimo' : 'Cuota'}: <b className="font-mono">{p.currency} {fmt(p.cuota)}</b>
                      {p.dia_pago ? ` · día ${p.dia_pago}` : ''}
                    </div>
                  ) : (
                    <div>Sin cuota fija</div>
                  )}
                  {restantes !== null && (
                    <div>
                      Cuotas: <b>{pagadas}</b> de <b>{p.total_cuotas}</b> · faltan <b>{restantes}</b>
                    </div>
                  )}
                  {disponible !== null && (
                    <div>
                      Disponible: <b className="font-mono">{p.currency} {fmt(disponible)}</b> de {fmt(p.limite || 0)}
                    </div>
                  )}
                  <div className="truncate">Paga desde: {cta ? `${cta.name} (${cta.currency})` : 'se elige al pagar'}</div>
                </div>

                {pct !== null && (
                  <div className={`h-1.5 rounded-full ${isDark ? 'bg-slate-800' : 'bg-slate-100'}`}>
                    <div className={`h-1.5 rounded-full ${p.tipo === 'tdc' ? 'bg-rose-500' : 'bg-emerald-500'}`} style={{ width: `${pct}%` }} />
                  </div>
                )}

                <div className="flex flex-wrap gap-1.5">
                  <button type="button" onClick={() => abrirMov(p, 'pago')} className="px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer">
                    Pagar
                  </button>
                  <button type="button" onClick={() => abrirMov(p, 'cargo')} className={`px-3 py-1.5 rounded-lg text-xs font-bold border cursor-pointer ${isDark ? 'border-slate-600 hover:bg-slate-800' : 'border-slate-300 hover:bg-slate-50'}`}>
                    {p.tipo === 'tdc' ? '+ Compra o cargo' : '+ Cargo / interés'}
                  </button>
                  {p.tipo !== 'tdc' && (
                    <button type="button" onClick={() => abrirMov(p, 'desembolso')} className={`px-3 py-1.5 rounded-lg text-xs font-bold border cursor-pointer ${isDark ? 'border-slate-600 hover:bg-slate-800' : 'border-slate-300 hover:bg-slate-50'}`}>
                      Recibí el dinero
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setHistorial(abierto ? null : p.id)}
                    className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer ${abierto ? 'bg-indigo-600 text-white' : isDark ? 'text-indigo-300 hover:bg-slate-800' : 'text-indigo-700 hover:bg-indigo-50'}`}
                  >
                    <History className="w-3.5 h-3.5" /> Historial ({p.movimientos.filter((m) => !m.anulado).length})
                  </button>
                </div>

                {abierto && (
                  <div className={`rounded-xl border divide-y text-xs ${isDark ? 'border-slate-700 divide-slate-800' : 'border-slate-200 divide-slate-100'}`}>
                    <div className="flex items-center justify-between px-3 py-2">
                      <span className={muted}>{p.fecha_inicio} · Deuda al anotarlo</span>
                      <span className="font-mono font-bold">
                        {p.currency} {fmt(p.saldo_inicial)}
                      </span>
                    </div>
                    {[...p.movimientos]
                      .sort((a, b) => (a.date + a.created_at).localeCompare(b.date + b.created_at))
                      .map((m) => {
                        const c = cuentaDe(m.account_id);
                        const sube = m.tipo !== 'pago';
                        return (
                          <div key={m.id} className={`flex items-center gap-2 px-3 py-2 ${m.anulado ? 'opacity-50 line-through' : ''}`}>
                            {sube ? <ArrowUpCircle className="w-4 h-4 text-rose-500 shrink-0" /> : <ArrowDownCircle className="w-4 h-4 text-emerald-500 shrink-0" />}
                            <div className="flex-1 min-w-0">
                              <div className="font-semibold">
                                {m.tipo === 'pago' ? (m.es_cuota === false ? 'Abono' : 'Pago de cuota') : m.tipo === 'desembolso' ? 'Recibí el dinero' : m.cargo_tipo === 'interes' ? 'Intereses cargados' : 'Compra / cargo'}
                                {m.anulado ? ' (anulado)' : ''}
                              </div>
                              <div className={`text-[11px] ${muted} truncate`}>
                                {m.date}
                                {c ? ` · ${c.name}: ${c.currency} ${fmt((m.monto_cuenta || 0) + (m.interes_cuenta || 0))}` : ''}
                                {m.interes_cuenta ? ` (intereses ${fmt(m.interes_cuenta)})` : ''}
                                {m.notes ? ` · ${m.notes}` : ''}
                              </div>
                            </div>
                            <span className={`font-mono font-bold whitespace-nowrap ${sube ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                              {sube ? '+' : '−'}
                              {fmt(m.capital)}
                            </span>
                            {!m.anulado && (
                              <button type="button" onClick={() => anular(p, m.id)} title="Anular" className="p-1 rounded-lg text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer">
                                <X className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        );
                      })}
                    <div className="flex items-center justify-between px-3 py-2 font-bold">
                      <span>Debes hoy</span>
                      <span className="font-mono">
                        {p.currency} {fmt(saldo)}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {saldados > 0 && (
        <button type="button" onClick={() => setVerSaldados(!verSaldados)} className={`text-xs font-bold underline cursor-pointer ${muted}`}>
          {verSaldados ? 'Ocultar créditos pagados' : `Ver ${saldados} crédito(s) ya pagados`}
        </button>
      )}

      {/* Ventana de pago / cargo / desembolso */}
      {movPara && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => setMovPara(null)}>
          <form onSubmit={guardarMov} onClick={(e) => e.stopPropagation()} className={`${card} w-full max-w-md space-y-3 max-h-[90vh] overflow-y-auto`}>
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold">
                  {movPara.tipo === 'pago' ? 'Registrar pago' : movPara.tipo === 'desembolso' ? 'Recibí el dinero del préstamo' : movPara.prestamo.tipo === 'tdc' ? 'Compra o cargo en la tarjeta' : 'Cargo o interés'}
                </h3>
                <p className={`text-[11px] ${muted}`}>
                  {movPara.prestamo.name} · Debes {movPara.prestamo.currency} {fmt(saldoPrestamo(movPara.prestamo))}
                </p>
              </div>
              <button type="button" onClick={() => setMovPara(null)} className="p-1 rounded-lg hover:bg-slate-200/60 dark:hover:bg-slate-700 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div>
              <label className={label}>Fecha *</label>
              <input type="date" value={mov.date} onChange={(e) => setMov({ ...mov, date: e.target.value })} className={input} />
            </div>

            {movPara.tipo !== 'cargo' && (
              <>
                <div>
                  <label className={label}>{movPara.tipo === 'pago' ? 'Cuenta de donde sale el pago *' : 'Cuenta donde entró el dinero *'}</label>
                  <SearchableSelect
                    value={mov.account_id}
                    onChange={(e) => {
                      const cur = cuentaDe(e.target.value)?.currency || movPara.prestamo.currency;
                      setMov({ ...mov, account_id: e.target.value, tasa: tasaPorDefecto(cur) });
                    }}
                    className={input}
                  >
                    <option value="">Seleccionar cuenta...</option>
                    {opcionesCuenta(movPara.prestamo.currency)}
                  </SearchableSelect>
                </div>
                <div>
                  <label className={label}>
                    {movPara.tipo === 'pago' ? 'Total pagado' : 'Monto que entró'} ({movCuenta?.currency || movPara.prestamo.currency}) *
                  </label>
                  <input type="text" inputMode="decimal" placeholder="0.00" value={mov.total} onChange={(e) => setMov({ ...mov, total: formatInputNumber(e.target.value) })} className={`${input} font-mono`} />
                </div>
                {movPara.tipo === 'pago' && (
                  <div>
                    <label className={label}>De ese total, ¿cuánto son intereses? ({movCuenta?.currency || movPara.prestamo.currency})</label>
                    <input type="text" inputMode="decimal" placeholder="0.00 (déjalo vacío si no sabes)" value={mov.interes} onChange={(e) => setMov({ ...mov, interes: formatInputNumber(e.target.value) })} className={`${input} font-mono`} />
                    <p className={`text-[10px] mt-1 ${muted}`}>Los intereses no bajan la deuda: se anotan como gasto en Ingresos/Gastos.</p>
                  </div>
                )}
                {movPara.tipo === 'pago' && interesNum > 0 && movCuenta && !USD_LIKE.includes(movCuenta.currency) && (
                  <div>
                    <label className={label}>Tasa del día ({movCuenta.currency === 'EUR' ? 'USD por EUR' : `${movCuenta.currency} por 1 USD`}) *</label>
                    <input type="number" step="any" value={mov.tasa} onChange={(e) => setMov({ ...mov, tasa: e.target.value })} className={`${input} font-mono`} />
                  </div>
                )}
              </>
            )}

            {(movPara.tipo === 'cargo' || !mismaMoneda) && (
              <div>
                <label className={label}>
                  {movPara.tipo === 'pago'
                    ? `¿Cuánto bajó la deuda? (${movPara.prestamo.currency}) *`
                    : movPara.tipo === 'desembolso'
                    ? `¿Cuánto subió la deuda? (${movPara.prestamo.currency}) *`
                    : `Monto (${movPara.prestamo.currency}) *`}
                </label>
                <input type="text" inputMode="decimal" placeholder="0.00" value={mov.capital} onChange={(e) => setMov({ ...mov, capital: formatInputNumber(e.target.value) })} className={`${input} font-mono`} />
              </div>
            )}

            {movPara.tipo === 'cargo' && (
              <div>
                <label className={label}>¿Qué es?</label>
                <SearchableSelect value={mov.cargo_tipo} onChange={(e) => setMov({ ...mov, cargo_tipo: e.target.value as 'consumo' | 'interes' })} className={input}>
                  <option value="consumo">{movPara.prestamo.tipo === 'tdc' ? 'Compra con la tarjeta' : 'Cargo / comisión'}</option>
                  <option value="interes">Intereses que cobró el banco</option>
                </SearchableSelect>
              </div>
            )}

            {movPara.tipo === 'pago' && (
              <label className="flex items-center gap-2 text-xs font-semibold cursor-pointer">
                <input type="checkbox" checked={mov.es_cuota} onChange={(e) => setMov({ ...mov, es_cuota: e.target.checked })} />
                Es la cuota del mes (desmárcalo si es un abono extra)
              </label>
            )}

            <div>
              <label className={label}>Notas / referencia</label>
              <input type="text" placeholder="Ej. referencia del banco" value={mov.notes} onChange={(e) => setMov({ ...mov, notes: e.target.value })} className={input} />
            </div>

            {movPara.tipo !== 'cargo' && capitalCalc > 0 && (
              <div className={`p-3 rounded-xl text-xs ${isDark ? 'bg-slate-800' : 'bg-slate-50'}`}>
                {movPara.tipo === 'pago' ? 'La deuda baja' : 'La deuda sube'} <b className="font-mono">{movPara.prestamo.currency} {fmt(capitalCalc)}</b> y queda en{' '}
                <b className="font-mono">
                  {movPara.prestamo.currency} {fmt(saldoPrestamo(movPara.prestamo) + (movPara.tipo === 'pago' ? -capitalCalc : capitalCalc))}
                </b>
                .
              </div>
            )}

            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setMovPara(null)} className={`px-4 py-2 rounded-xl text-xs font-bold cursor-pointer ${isDark ? 'bg-slate-800' : 'bg-slate-100'}`}>
                Cancelar
              </button>
              <button type="submit" className="px-4 py-2 rounded-xl text-xs font-bold bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer">
                Guardar
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

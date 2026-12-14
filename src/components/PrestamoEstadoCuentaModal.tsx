'use client';

import React, { useMemo, useState } from 'react';
import { Account, Prestamo } from '@/types';
import { estadoDeCuentaPrestamo, tipoLabel } from '@/lib/prestamos';
import { formatCurrency } from '@/lib/formatters';
import { exportPrestamoStatementToExcel } from '@/lib/excel-export';
import { X, FileSpreadsheet, Printer } from 'lucide-react';

interface Props {
  prestamo: Prestamo;
  accounts: Account[];
  isDark: boolean;
  onClose: () => void;
  onAnular: (movId: string) => void;
}

const fmt = (n: number) => formatCurrency(n, 2);
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);

export function PrestamoEstadoCuentaModal({ prestamo: p, accounts, isDark, onClose, onAnular }: Props) {
  const [desde, setDesde] = useState('');
  const [hasta, setHasta] = useState('');
  const ec = useMemo(() => estadoDeCuentaPrestamo(p, desde || undefined, hasta || undefined), [p, desde, hasta]);
  const cuentaDe = (id?: string) => accounts.find((a) => a.id === id);
  const cur = p.currency;
  const periodo = desde || hasta ? `${desde || 'inicio'} al ${hasta || 'hoy'}` : 'Todo el historial';
  const monedasInteres = Array.from(new Set(ec.filas.filter((f) => f.interes).map((f) => cuentaDe(f.account_id)?.currency || cur)));
  const interesTxt = monedasInteres.length === 1 ? `${monedasInteres[0]} ${fmt(ec.totalIntereses)}` : monedasInteres.length === 0 ? '0.00' : 'varias monedas';

  const cuentaTxt = (accountId?: string) => {
    const c = cuentaDe(accountId);
    return c ? `${c.name} (${c.currency})` : '';
  };
  const interesFila = (f: (typeof ec.filas)[number]) => (f.interes ? `${cuentaDe(f.account_id)?.currency || cur} ${fmt(f.interes)}` : '');

  const resumen = [
    { CONCEPTO: 'Crédito', DETALLE: p.name },
    { CONCEPTO: 'Tipo', DETALLE: tipoLabel(p.tipo) },
    { CONCEPTO: 'Banco / acreedor', DETALLE: p.acreedor || '' },
    { CONCEPTO: 'Moneda', DETALLE: cur },
    { CONCEPTO: 'Período', DETALLE: periodo },
    { CONCEPTO: 'Saldo anterior', DETALLE: ec.saldoAnterior },
    { CONCEPTO: 'Total cargos (+)', DETALLE: ec.totalCargos },
    { CONCEPTO: 'Total pagado a la deuda (-)', DETALLE: ec.totalAbonos },
    { CONCEPTO: 'Intereses pagados aparte', DETALLE: interesTxt },
    { CONCEPTO: 'Deuda al final', DETALLE: ec.saldoFinal },
    { CONCEPTO: 'Fecha de emisión', DETALLE: new Date().toLocaleString() },
  ];

  const exportar = () => {
    exportPrestamoStatementToExcel(
      p.name,
      ec.filas.map((f) => ({
        Fecha: f.date,
        Concepto: f.concepto,
        Cuenta: cuentaTxt(f.account_id),
        'Notas / referencia': f.notes || '',
        [`Cargos (+) ${cur}`]: f.cargo || '',
        [`Pagos (-) ${cur}`]: f.abono || '',
        'Intereses pagados': interesFila(f),
        [`Deuda ${cur}`]: f.saldo,
      })),
      resumen
    );
  };

  const imprimir = () => {
    const w = window.open('', '_blank');
    if (!w) return alert('El navegador bloqueó la ventana. Permite ventanas emergentes para imprimir.');
    const filas = ec.filas
      .map(
        (f) =>
          `<tr><td>${esc(f.date)}</td><td>${esc(f.concepto)}${f.notes ? `<br><small>${esc(f.notes)}</small>` : ''}</td><td>${esc(cuentaTxt(f.account_id))}</td>` +
          `<td class="n">${f.cargo ? fmt(f.cargo) : ''}</td><td class="n">${f.abono ? fmt(f.abono) : ''}</td><td class="n">${esc(interesFila(f))}</td><td class="n"><b>${fmt(f.saldo)}</b></td></tr>`
      )
      .join('');
    w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Estado de cuenta ${esc(p.name)}</title>
<style>body{font-family:Arial,sans-serif;font-size:12px;margin:24px;color:#111}h1{font-size:18px;margin:0}p{margin:2px 0}
table{width:100%;border-collapse:collapse;margin-top:14px}th,td{border-bottom:1px solid #ddd;padding:5px;text-align:left;vertical-align:top}
th{background:#f1f5f9}.n{text-align:right;white-space:nowrap}.r{display:flex;gap:24px;margin-top:10px}.r div{border:1px solid #ddd;padding:6px 10px;border-radius:6px}</style></head><body>
<h1>Estado de cuenta: ${esc(p.name)}</h1>
<p>${esc(tipoLabel(p.tipo))}${p.acreedor ? ' · ' + esc(p.acreedor) : ''} · Moneda ${esc(cur)}</p>
<p>Período: ${esc(periodo)} · Emitido: ${esc(new Date().toLocaleString())}</p>
<div class="r"><div>Saldo anterior<br><b>${fmt(ec.saldoAnterior)}</b></div><div>Cargos (+)<br><b>${fmt(ec.totalCargos)}</b></div><div>Pagos (-)<br><b>${fmt(ec.totalAbonos)}</b></div><div>Intereses pagados<br><b>${esc(interesTxt)}</b></div><div>Deuda al final<br><b>${esc(cur)} ${fmt(ec.saldoFinal)}</b></div></div>
<table><thead><tr><th>Fecha</th><th>Concepto</th><th>Cuenta</th><th class="n">Cargos (+)</th><th class="n">Pagos (-)</th><th class="n">Intereses</th><th class="n">Deuda</th></tr></thead><tbody>${filas}</tbody></table>
<script>window.onload=function(){window.print()}</script></body></html>`);
    w.document.close();
  };

  const card = isDark ? 'bg-slate-900 border-slate-700 text-white' : 'bg-white border-slate-200 text-slate-900';
  const muted = isDark ? 'text-slate-400' : 'text-slate-500';
  const input = `text-xs rounded-lg px-2 py-1.5 border font-semibold ${isDark ? 'bg-slate-800 border-slate-700 text-white' : 'bg-white border-slate-300'}`;
  const tile = `p-2.5 rounded-xl border ${isDark ? 'bg-slate-800/70 border-slate-700' : 'bg-slate-50 border-slate-200'}`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-2 sm:p-4" onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} className={`w-full max-w-5xl max-h-[95vh] flex flex-col rounded-2xl border shadow-2xl ${card}`}>
        <div className="p-4 sm:p-5 border-b border-slate-200 dark:border-slate-700 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <span className="text-[10px] uppercase font-black tracking-widest px-2 py-0.5 rounded-md bg-indigo-600 text-white">Estado de cuenta</span>
            <h2 className="text-lg font-black mt-1">{p.name}</h2>
            <p className={`text-xs ${muted}`}>
              {tipoLabel(p.tipo)}
              {p.acreedor ? ` · ${p.acreedor}` : ''} · Moneda {cur}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className={`text-[11px] font-bold ${muted}`}>Desde</label>
            <input type="date" value={desde} onChange={(e) => setDesde(e.target.value)} className={input} />
            <label className={`text-[11px] font-bold ${muted}`}>Hasta</label>
            <input type="date" value={hasta} onChange={(e) => setHasta(e.target.value)} className={input} />
            <button type="button" onClick={exportar} title="Descargar Excel" className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer">
              <FileSpreadsheet className="w-3.5 h-3.5" /> Excel
            </button>
            <button type="button" onClick={imprimir} title="Imprimir o guardar como PDF" className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold bg-slate-700 hover:bg-slate-800 text-white cursor-pointer">
              <Printer className="w-3.5 h-3.5" /> PDF
            </button>
            <button type="button" onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-200/60 dark:hover:bg-slate-700 cursor-pointer">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-4 grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs">
          <div className={tile}>
            <span className={`block text-[10px] font-bold uppercase ${muted}`}>Saldo anterior</span>
            <b className="font-mono">{fmt(ec.saldoAnterior)}</b>
          </div>
          <div className={tile}>
            <span className="block text-[10px] font-bold uppercase text-rose-500">Cargos (+)</span>
            <b className="font-mono">{fmt(ec.totalCargos)}</b>
          </div>
          <div className={tile}>
            <span className="block text-[10px] font-bold uppercase text-emerald-500">Pagado a la deuda (−)</span>
            <b className="font-mono">{fmt(ec.totalAbonos)}</b>
          </div>
          <div className={tile}>
            <span className="block text-[10px] font-bold uppercase text-amber-500">Intereses pagados</span>
            <b className="font-mono">{interesTxt}</b>
          </div>
          <div className={tile}>
            <span className="block text-[10px] font-bold uppercase text-indigo-500">Deuda al final</span>
            <b className="font-mono">
              {cur} {fmt(ec.saldoFinal)}
            </b>
          </div>
        </div>

        <div className="flex-1 overflow-auto px-4 pb-4">
          {ec.filas.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-400 italic">No hay movimientos en estas fechas.</div>
          ) : (
            <table className="w-full text-xs">
              <thead className={`sticky top-0 ${isDark ? 'bg-slate-800' : 'bg-slate-100'}`}>
                <tr className="text-left">
                  <th className="p-2">Fecha</th>
                  <th className="p-2">Concepto</th>
                  <th className="p-2">Cuenta</th>
                  <th className="p-2 text-right">Cargos (+)</th>
                  <th className="p-2 text-right">Pagos (−)</th>
                  <th className="p-2 text-right">Intereses</th>
                  <th className="p-2 text-right">Deuda</th>
                  <th className="p-2" />
                </tr>
              </thead>
              <tbody className={`divide-y ${isDark ? 'divide-slate-800' : 'divide-slate-100'}`}>
                {ec.filas.map((f) => (
                  <tr key={f.id}>
                    <td className="p-2 whitespace-nowrap font-mono">{f.date}</td>
                    <td className="p-2">
                      <div className="font-semibold">{f.concepto}</div>
                      {f.notes && <div className={`text-[11px] ${muted}`}>{f.notes}</div>}
                    </td>
                    <td className={`p-2 ${muted}`}>{cuentaTxt(f.account_id)}</td>
                    <td className="p-2 text-right font-mono text-rose-600 dark:text-rose-400">{f.cargo ? fmt(f.cargo) : ''}</td>
                    <td className="p-2 text-right font-mono text-emerald-600 dark:text-emerald-400">{f.abono ? fmt(f.abono) : ''}</td>
                    <td className={`p-2 text-right font-mono whitespace-nowrap ${muted}`}>{interesFila(f)}</td>
                    <td className="p-2 text-right font-mono font-bold">{fmt(f.saldo)}</td>
                    <td className="p-2 text-right">
                      {f.movId && (
                        <button type="button" onClick={() => onAnular(f.movId!)} title="Anular este movimiento" className="p-1 rounded-lg text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer">
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}

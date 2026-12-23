'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { CalendarClock, CheckSquare, Square, X, CheckCircle2, AlertTriangle } from 'lucide-react';
import { AppMode } from '@/types';
import { localDateStr } from '@/lib/dates';
import {
  bulkShiftMovementsDate,
  DateShiftCandidate,
  listMovementsByDate,
} from '@/lib/date-shift';

interface BulkDateShiftModalProps {
  isOpen: boolean;
  onClose: () => void;
  appMode: AppMode;
  onSuccess: () => void;
}

function yesterdayIso(todayIso: string): string {
  const [y, m, d] = todayIso.split('-').map(Number);
  const dt = new Date(y, m - 1, d - 1);
  const yy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function BulkDateShiftModal({
  isOpen,
  onClose,
  appMode,
  onSuccess,
}: BulkDateShiftModalProps) {
  const today = localDateStr();
  const [fromDate, setFromDate] = useState(today);
  const [toDate, setToDate] = useState(() => yesterdayIso(today));
  const [candidates, setCandidates] = useState<DateShiftCandidate[]>([]);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [isSaving, setIsSaving] = useState(false);
  const [resultMsg, setResultMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const t = localDateStr();
    setFromDate(t);
    setToDate(yesterdayIso(t));
    setResultMsg(null);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !fromDate) return;
    const list = listMovementsByDate(fromDate, appMode);
    setCandidates(list);
    setSelectedKeys(new Set(list.map((c) => c.key)));
  }, [isOpen, fromDate, appMode]);

  const allSelected = useMemo(
    () => candidates.length > 0 && selectedKeys.size === candidates.length,
    [candidates, selectedKeys]
  );

  if (!isOpen) return null;

  const toggleOne = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAll = () => {
    if (allSelected) setSelectedKeys(new Set());
    else setSelectedKeys(new Set(candidates.map((c) => c.key)));
  };

  const handleApply = async () => {
    if (!toDate || toDate === fromDate) {
      alert('Elige una fecha destino distinta a la fecha origen.');
      return;
    }
    const chosen = candidates.filter((c) => selectedKeys.has(c.key));
    if (chosen.length === 0) {
      alert('Selecciona al menos un registro para cambiarle la fecha.');
      return;
    }
    setIsSaving(true);
    setResultMsg(null);
    try {
      const res = await bulkShiftMovementsDate(
        chosen.map((c) => ({ kind: c.kind, id: c.id })),
        toDate,
        appMode
      );
      onSuccess();
      const list = listMovementsByDate(fromDate, appMode);
      setCandidates(list);
      setSelectedKeys(new Set(list.map((c) => c.key)));
      if (res.failed > 0) {
        setResultMsg(
          `Se movieron ${res.moved} registros a ${toDate} (${res.failed} quedaron pendientes de red y se reintentarán automáticamente).`
        );
      } else {
        setResultMsg(`¡Listo! Se pasaron ${res.moved} registros a ${toDate} y quedaron guardados en Supabase.`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.startsWith('El día')) alert(msg);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={() => !isSaving && onClose()}
    >
      <div
        className="bg-white rounded-2xl max-w-xl w-full p-5 shadow-2xl space-y-4 text-slate-800 max-h-[90vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-100 pb-3">
          <div className="flex items-center gap-2">
            <CalendarClock className="w-5 h-5 text-amber-600" />
            <div>
              <h3 className="text-base font-bold text-slate-900">
                Cambiar Fecha en Lote ({appMode === 'mayor' ? 'Modo Mayor' : 'Modo Detal'})
              </h3>
              <p className="text-[11px] text-slate-500">
                Mueve abonos, ventas y gastos de una fecha a otra sin alterar saldos ni deudas.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            className="w-7 h-7 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1">
              Tomar registros con fecha:
            </label>
            <input
              type="date"
              value={fromDate}
              onChange={(e) => {
                setFromDate(e.target.value);
                setResultMsg(null);
              }}
              className="w-full text-xs font-bold border border-slate-300 rounded-xl px-3 py-2"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-emerald-700 mb-1">
              Pasarlos a la nueva fecha:
            </label>
            <input
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              className="w-full text-xs font-bold border border-emerald-400 bg-emerald-50/50 rounded-xl px-3 py-2"
            />
          </div>
        </div>

        {resultMsg && (
          <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-300 text-emerald-900 text-xs font-semibold flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>{resultMsg}</span>
          </div>
        )}

        <div className="flex items-center justify-between text-xs pt-1">
          <span className="font-semibold text-slate-600">
            {candidates.length === 0
              ? `No hay registros con fecha ${fromDate}`
              : `${selectedKeys.size} de ${candidates.length} seleccionados`}
          </span>
          {candidates.length > 0 && (
            <button
              type="button"
              onClick={toggleAll}
              className="text-sky-600 hover:text-sky-800 font-bold cursor-pointer inline-flex items-center gap-1"
            >
              {allSelected ? <CheckSquare className="w-3.5 h-3.5" /> : <Square className="w-3.5 h-3.5" />}
              <span>{allSelected ? 'Desmarcar todos' : 'Marcar todos'}</span>
            </button>
          )}
        </div>

        <div className="flex-1 overflow-y-auto border border-slate-200 rounded-xl divide-y divide-slate-100 min-h-[160px] max-h-[320px]">
          {candidates.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-400">
              No se encontraron abonos, ventas ni gastos en {fromDate} ({appMode.toUpperCase()}).
            </div>
          ) : (
            candidates.map((c) => {
              const checked = selectedKeys.has(c.key);
              const timeStr = c.createdAt
                ? new Date(c.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                : '';
              return (
                <label
                  key={c.key}
                  className={`flex items-center justify-between gap-2 px-3 py-2 text-xs cursor-pointer transition ${
                    checked ? 'bg-amber-50/50 hover:bg-amber-50' : 'bg-white hover:bg-slate-50 opacity-60'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleOne(c.key)}
                      className="w-4 h-4 accent-amber-600 rounded cursor-pointer shrink-0"
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-bold text-slate-900 truncate">{c.who}</span>
                        <span
                          className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                            c.kind === 'abono'
                              ? 'bg-emerald-100 text-emerald-800'
                              : c.kind === 'gasto'
                              ? 'bg-rose-100 text-rose-800'
                              : 'bg-blue-100 text-blue-800'
                          }`}
                        >
                          {c.kindLabel}
                        </span>
                        {timeStr && <span className="text-[10px] text-slate-400">{timeStr}</span>}
                      </div>
                    </div>
                  </div>
                  <span className="font-mono font-bold text-slate-800 whitespace-nowrap shrink-0">
                    {c.amountLabel}
                  </span>
                </label>
              );
            })
          )}
        </div>

        <div className="flex items-start gap-2 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-2.5">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <span>
            Desmarca cualquier movimiento que <strong>sí corresponda a hoy</strong> antes de confirmar.
          </span>
        </div>

        <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-800 cursor-pointer"
          >
            Cerrar
          </button>
          <button
            type="button"
            onClick={handleApply}
            disabled={isSaving || selectedKeys.size === 0 || !toDate || toDate === fromDate}
            className="px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 disabled:opacity-40 text-white text-xs font-bold shadow-xs transition cursor-pointer"
          >
            {isSaving
              ? 'Guardando en Supabase...'
              : `Pasar ${selectedKeys.size} registro(s) a ${toDate}`}
          </button>
        </div>
      </div>
    </div>
  );
}

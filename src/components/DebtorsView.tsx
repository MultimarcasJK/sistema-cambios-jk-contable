'use client';

import React, { useState, useMemo } from 'react';
import { Debtor, DebtPayment, Account, Currency, Client, TransactionDetal, TransactionMayor } from '@/types';
import { newestFirst } from '@/lib/order';
import { StorageService } from '@/lib/storage';
import { anularAbono } from '@/lib/anular-abono';
import { CurrencyService } from '@/lib/currencies';
import { ShareVoucherModal, VoucherData } from './ShareVoucherModal';
import { ClientHistoryModal } from './ClientHistoryModal';
import { DebtDetailModal } from './DebtDetailModal';
import { parseFormattedNumber, formatCurrency, formatRegionalAmount, formatInputNumber } from '@/lib/formatters';
import {
  Users,
  Plus,
  Search,
  CheckCircle,
  ArrowDownLeft,
  Phone,
  Share2,
  Calendar,
  Wallet,
  Receipt,
  Coins,
  FileText,
  Trash2,
  Pencil,
  History,
  CalendarClock,
} from 'lucide-react';
import { localDateStr } from '@/lib/dates';
import { getEffectiveDate, usePinnedDate } from '@/lib/pinned-date';
import { DatePinToggle } from '@/components/DatePinToggle';
import { changeMovementDate } from '@/lib/date-shift';
import { stripManualTag, LostDebtCandidate } from '@/lib/debtor-sync';
import { knownClientNames, openEditRecord, runEdit } from '@/components/EditRecordModal';
import { SearchableSelect } from '@/components/SearchableSelect';
import { IncognitoPanel } from '@/components/IncognitoPanel';
import { getUltimaCuentaAbono, setUltimaCuentaAbono } from '@/lib/ultima-cuenta-abono';

// Botón "Revisar deudas perdidas": oculto, ya se usó para recuperar las deudas que borró el
// recálculo. Poner en true para volver a mostrarlo.
const SHOW_LOST_DEBTS_BUTTON = false;

interface DebtorsProps {
  debtors: Debtor[];
  accounts?: Account[];
  clients?: Client[];
  detalTxs?: TransactionDetal[];
  mayorTxs?: TransactionMayor[];
  onDataChange: () => void;
  appMode?: import('@/types').AppMode;
}

export function DebtorsView({
  debtors,
  accounts = [],
  clients,
  detalTxs,
  mayorTxs,
  onDataChange,
  appMode,
}: DebtorsProps) {
  const effectiveMode = appMode || StorageService.getAppMode();
  const { pinnedDate, pinDate, unpinDate } = usePinnedDate(effectiveMode);
  const [searchTerm, setSearchTerm] = useState('');
  const [showAlDia, setShowAlDia] = useState(false);
  const [isAdding, setIsAdding] = useState(false);
  const [paymentModalDebtor, setPaymentModalDebtor] = useState<Debtor | null>(null);
  const [paymentCurrency, setPaymentCurrency] = useState<Currency>('USD');
  const [paymentAmount, setPaymentAmount] = useState('');
  const [paymentAmountCurrency, setPaymentAmountCurrency] = useState('');
  const [paymentRate, setPaymentRate] = useState('');
  const [paymentDate, setPaymentDate] = useState(() => getEffectiveDate(effectiveMode));
  const [paymentAccountId, setPaymentAccountId] = useState('');
  const [paymentNotes, setPaymentNotes] = useState('');
  const [voucherData, setVoucherData] = useState<VoucherData | null>(null);
  const [selectedClientForHistory, setSelectedClientForHistory] = useState<string | null>(null);
  const [detailDebtor, setDetailDebtor] = useState<Debtor | null>(null);
  const [activeTab, setActiveTab] = useState<'debtors' | 'payments'>('debtors');
  // Revisión de deudas anotadas a mano que el recálculo borró (antes de la marca [MANUAL])
  const [lostDebts, setLostDebts] = useState<LostDebtCandidate[] | null>(null);
  const [lostAmounts, setLostAmounts] = useState<Record<string, string>>({});
  const [checkingLost, setCheckingLost] = useState(false);

  const checkLostDebts = async () => {
    setCheckingLost(true);
    try {
      const found = await StorageService.findLostDebts(appMode);
      setLostDebts(found);
      setLostAmounts(Object.fromEntries(found.map((c) => [c.client_name, c.old_debt.toFixed(2)])));
    } finally {
      setCheckingLost(false);
    }
  };

  const recoverLostDebt = (c: LostDebtCandidate) => {
    const amount = parseFormattedNumber(lostAmounts[c.client_name] || '');
    if (!amount || amount <= 0) {
      alert('Escribe el monto que debía anotado a mano.');
      return;
    }
    if (!confirm(`¿Volver a anotar ${amount.toFixed(2)} USD de deuda a ${c.client_name}? Quedará en ${(c.current_debt + amount).toFixed(2)} USD.`)) return;
    StorageService.addManualDebt({ client_name: c.client_name, amount }, appMode);
    setLostDebts((prev) => (prev || []).filter((x) => x.client_name !== c.client_name));
    onDataChange();
  };

  const availableCurrencies = useMemo(() => CurrencyService.getCurrencies(), []);

  const allPayments = useMemo(() => {
    return newestFirst(StorageService.getDebtPayments(appMode));
  }, [debtors, appMode]);

  // Formulario nuevo deudor
  const [newDebtor, setNewDebtor] = useState({
    client_name: '',
    current_debt: '',
    phone: '',
    notes: '',
  });

  // Lista unificada de nombres de clientes para el desplegable (ordenada A-Z)
  const allClientOptions = useMemo(() => {
    const map = new Map<string, { name: string; debt?: number; phone?: string; notes?: string }>();

    (clients || []).forEach((c) => {
      if (c.name && c.name.trim()) {
        const upper = c.name.trim().toUpperCase();
        map.set(upper, {
          name: upper,
          phone: c.phone,
          notes: c.notes,
          debt: c.current_debt,
        });
      }
    });

    (debtors || []).forEach((d) => {
      if (d.client_name && d.client_name.trim()) {
        const upper = d.client_name.trim().toUpperCase();
        const existing = map.get(upper);
        map.set(upper, {
          name: upper,
          debt: d.current_debt,
          phone: d.phone || existing?.phone,
          notes: stripManualTag(d.notes) || existing?.notes,
        });
      }
    });

    return Array.from(map.values()).sort((a, b) =>
      a.name.localeCompare(b.name, 'es', { sensitivity: 'base' })
    );
  }, [clients, debtors]);

  const existingDebtorFound = useMemo(() => {
    const trimmed = (newDebtor.client_name || '').trim().toUpperCase();
    if (!trimmed) return null;
    return debtors.find((d) => (d.client_name || '').trim().toUpperCase() === trimmed) || null;
  }, [newDebtor.client_name, debtors]);

  const handleClientNameChange = (val: string) => {
    const upper = val.toUpperCase();
    const matched = allClientOptions.find((c) => c.name === upper.trim());

    setNewDebtor((prev) => ({
      ...prev,
      client_name: val,
      phone: prev.phone || matched?.phone || '',
      notes: prev.notes || matched?.notes || '',
    }));
  };

  const totalDebt = useMemo(() => {
    return debtors.filter((d) => (d.current_debt || 0) > 0).reduce((sum, d) => sum + d.current_debt, 0);
  }, [debtors]);

  const totalCredit = useMemo(() => {
    return debtors.filter((d) => (d.current_debt || 0) < 0).reduce((sum, d) => sum + Math.abs(d.current_debt), 0);
  }, [debtors]);

  // Los clientes en $0.00 (al día) no se borran: solo se ocultan de la lista.
  // Si vuelven a deber o quedan con saldo a favor, aparecen solos.
  const isAlDia = (d: Debtor) => Math.abs(d.current_debt || 0) < 0.005;
  const alDiaCount = useMemo(() => debtors.filter(isAlDia).length, [debtors]);

  const filteredDebtors = useMemo(() => {
    const term = searchTerm.toLowerCase();
    return debtors
      // Al buscar por nombre se muestran todos, incluso los que están al día
      .filter((d) => showAlDia || term !== '' || !isAlDia(d))
      .filter((d) => (d.client_name || '').toLowerCase().includes(term))
      .sort((a, b) => (a.client_name || '').localeCompare(b.client_name || '', 'es', { sensitivity: 'base' }));
  }, [debtors, searchTerm, showAlDia]);

  const handleAddDebtor = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newDebtor.client_name) {
      alert('Por favor ingrese el nombre del cliente');
      return;
    }

    StorageService.addManualDebt({
      client_name: newDebtor.client_name.trim().toUpperCase(),
      amount: parseFloat(newDebtor.current_debt) || 0,
      phone: newDebtor.phone.trim() || undefined,
      notes: newDebtor.notes.trim() || undefined,
    }, appMode);

    setIsAdding(false);
    setNewDebtor({ client_name: '', current_debt: '', phone: '', notes: '' });
    onDataChange();
  };

  const openPaymentModal = (debtor: Debtor) => {
    setPaymentModalDebtor(debtor);
    setPaymentCurrency('USD');
    setPaymentAmount('');
    setPaymentAmountCurrency('');
    setPaymentRate('');
    setPaymentDate(getEffectiveDate(effectiveMode));
    setPaymentAccountId(getUltimaCuentaAbono(effectiveMode, accounts));
    setPaymentNotes('');
  };

  const handleDeletePayment = async (pay: DebtPayment) => {
    const ok = await anularAbono(
      pay,
      appMode,
      '¿Deseas eliminar este registro de abono? Se revertirá el saldo de la cuenta receptora y se volverá a sumar la deuda al cliente.'
    );
    if (ok) onDataChange();
  };

  const handleDeleteDebtor = async (debtor: Debtor) => {
    if (confirm(`¿Estás seguro de eliminar al deudor "${debtor.client_name}"?`)) {
      await StorageService.deleteDebtor(debtor.id, appMode, debtor.client_name);
      onDataChange();
    }
  };

  // Sincronizar monto USD cuando cambia moneda, monto en moneda o tasa
  const handleAmountCurrencyChange = (val: string, rateVal?: string, curr?: Currency) => {
    setPaymentAmountCurrency(val);
    const activeCurr = curr || paymentCurrency;
    const rate = parseFloat(rateVal !== undefined ? rateVal : paymentRate);
    const qty = parseFormattedNumber(val);

    if (qty > 0 && !isNaN(rate) && rate > 0) {
      if (activeCurr === 'EUR') {
        setPaymentAmount((qty * rate).toFixed(2));
      } else {
        setPaymentAmount((qty / rate).toFixed(2));
      }
    }
  };

  const handleRateChange = (rateVal: string) => {
    setPaymentRate(rateVal);
    const rate = parseFloat(rateVal);
    const qty = parseFormattedNumber(paymentAmountCurrency);

    if (qty > 0 && !isNaN(rate) && rate > 0) {
      if (paymentCurrency === 'EUR') {
        setPaymentAmount((qty * rate).toFixed(2));
      } else {
        setPaymentAmount((qty / rate).toFixed(2));
      }
    }
  };

  const handleApplyPayment = (e: React.FormEvent) => {
    e.preventDefault();
    if (!paymentModalDebtor) return;
    const amountUsd = parseFormattedNumber(paymentAmount);
    if (amountUsd <= 0) {
      alert('Ingrese un monto válido de abono');
      return;
    }

    const isForeign = paymentCurrency !== 'USD' && paymentCurrency !== 'USDT';
    const amountCurr = isForeign ? (parseFormattedNumber(paymentAmountCurrency) || amountUsd) : amountUsd;
    const rate = isForeign ? (parseFloat(paymentRate) || 1) : 1;

    StorageService.addDebtPayment({
      debtor_id: paymentModalDebtor.id,
      client_name: paymentModalDebtor.client_name,
      date: paymentDate,
      amount: amountUsd,
      currency: paymentCurrency,
      amount_currency: amountCurr,
      exchange_rate: rate,
      account_id: paymentAccountId || undefined,
      notes: paymentNotes.trim() || undefined,
    }, appMode);
    setUltimaCuentaAbono(appMode, paymentAccountId);

    setPaymentModalDebtor(null);
    setPaymentAmount('');
    setPaymentAmountCurrency('');
    setPaymentRate('');
    setPaymentNotes('');
    setPaymentAccountId('');
    onDataChange();
  };

  const handleOpenVoucher = (debtor: Debtor) => {
    // Buscar el último abono registrado para este deudor
    const debtorPayments = allPayments.filter((p) => p.debtor_id === debtor.id || p.client_name.toUpperCase() === debtor.client_name.toUpperCase());
    const lastPayment = debtorPayments.length > 0 ? debtorPayments[0] : undefined;

    setVoucherData({
      clientName: debtor.client_name,
      phone: debtor.phone,
      currentDebt: debtor.current_debt,
      lastPaymentDate: lastPayment?.date,
      lastPaymentAmount: lastPayment?.amount,
      notes: stripManualTag(debtor.notes) || undefined,
    });
  };

  return (
    <div className="space-y-6">
      {/* Resumen Superior */}
      <div className="bg-gradient-to-r from-blue-700 via-indigo-800 to-slate-900 text-white p-5 rounded-2xl shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-6">
          <div>
            <span className="text-xs uppercase font-semibold text-blue-200 tracking-wider">
              Total Cuentas por Cobrar (Deudores)
            </span>
            <div className="text-2xl sm:text-3xl font-black font-mono mt-1 text-rose-300">
              ${totalDebt.toLocaleString('en-US', { minimumFractionDigits: 2 })} USD
            </div>
            <p className="text-xs text-blue-200">
              {debtors.filter((d) => d.current_debt > 0).length} clientes deben al negocio
            </p>
          </div>

          <div className="border-l border-blue-500/40 pl-6">
            <span className="text-xs uppercase font-semibold text-emerald-200 tracking-wider">
              Total Saldos a Favor (Abonos)
            </span>
            <div className="text-2xl sm:text-3xl font-black font-mono mt-1 text-emerald-300">
              +${totalCredit.toLocaleString('en-US', { minimumFractionDigits: 2 })} USD
            </div>
            <p className="text-xs text-emerald-200">
              {debtors.filter((d) => d.current_debt < 0).length} clientes con saldo a su favor
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-2 self-start sm:self-auto">
        <button
          onClick={() => setIsAdding(!isAdding)}
          className="flex items-center space-x-2 bg-white text-blue-700 hover:bg-blue-50 font-bold text-xs px-4 py-2.5 rounded-xl transition shadow-sm self-start sm:self-auto"
        >
          <Plus className="w-4 h-4" />
          <span>Agregar Cliente / Deuda</span>
        </button>
        {SHOW_LOST_DEBTS_BUTTON && (
        <button
          onClick={checkLostDebts}
          disabled={checkingLost}
          className="flex items-center space-x-2 bg-blue-500/30 text-white hover:bg-blue-500/50 font-bold text-xs px-4 py-2 rounded-xl transition disabled:opacity-60"
        >
          <History className="w-4 h-4" />
          <span>{checkingLost ? 'Revisando...' : 'Revisar deudas perdidas'}</span>
        </button>
        )}
        </div>
      </div>

      <IncognitoPanel accounts={accounts} appMode={appMode} onDataChange={onDataChange} />

      {/* Deudas anotadas a mano que el recálculo borró */}
      {lostDebts && (
        <div className="bg-white p-5 rounded-2xl border border-amber-300 shadow-sm">
          <div className="flex items-start justify-between gap-3 mb-3">
            <div>
              <h3 className="text-sm font-bold text-slate-900">Deudas anotadas a mano que se perdieron</h3>
              <p className="text-xs text-slate-500">
                Clientes cuyo saldo en un cierre anterior a su primera venta o abono (o en Supabase) era mayor que el de hoy.
                Revisa el monto antes de recuperarlo: se suma a lo que ya deben por sus operaciones.
              </p>
            </div>
            <button onClick={() => setLostDebts(null)} className="text-xs font-semibold text-slate-500 hover:text-slate-800">Cerrar</button>
          </div>
          {lostDebts.length === 0 ? (
            <p className="text-xs font-semibold text-emerald-700">No se encontró ninguna deuda perdida.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-slate-500 border-b">
                    <th className="py-2 pr-3">Cliente</th>
                    <th className="py-2 pr-3">Debe hoy</th>
                    <th className="py-2 pr-3">Debía antes</th>
                    <th className="py-2 pr-3">Dónde</th>
                    <th className="py-2 pr-3">Monto a recuperar</th>
                    <th className="py-2"></th>
                  </tr>
                </thead>
                <tbody>
                  {lostDebts.map((c) => (
                    <tr key={c.client_name} className="border-b last:border-0">
                      <td className="py-2 pr-3 font-bold text-slate-900">{c.client_name}</td>
                      <td className="py-2 pr-3 font-mono">${c.current_debt.toFixed(2)}</td>
                      <td className="py-2 pr-3 font-mono font-bold text-rose-600">${c.old_debt.toFixed(2)}</td>
                      <td className="py-2 pr-3 text-slate-600">
                        {c.source === 'cierre' ? `Cierre del ${c.source_date}` : 'Supabase'}
                      </td>
                      <td className="py-2 pr-3">
                        <input
                          type="text"
                          inputMode="decimal"
                          value={lostAmounts[c.client_name] || ''}
                          onChange={(e) => setLostAmounts((prev) => ({ ...prev, [c.client_name]: e.target.value }))}
                          className="w-28 font-mono border border-slate-300 rounded-lg px-2 py-1"
                        />
                      </td>
                      <td className="py-2">
                        <button
                          onClick={() => recoverLostDebt(c)}
                          className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold px-3 py-1.5 rounded-lg"
                        >
                          Recuperar
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Formulario Nuevo Deudor */}
      {isAdding && (
        <div className="bg-white p-5 rounded-2xl border border-blue-200 shadow-sm">
          <h3 className="text-sm font-bold text-slate-900 mb-3">Registrar Cuenta por Cobrar</h3>
          <form onSubmit={handleAddDebtor} className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Cliente *</label>
              <input
                type="text"
                list="debtors-clients-list"
                placeholder="Escribe o selecciona cliente..."
                value={newDebtor.client_name}
                onChange={(e) => handleClientNameChange(e.target.value)}
                className="w-full text-xs font-bold border border-slate-300 rounded-lg px-3 py-2 uppercase focus:ring-2 focus:ring-blue-500 focus:outline-none"
                required
              />
              <datalist id="debtors-clients-list">
                {allClientOptions.map((c) => {
                  const hasDebt = c.debt !== undefined;
                  const label = hasDebt
                    ? c.debt! > 0
                      ? `${c.name} (Debe: $${formatCurrency(c.debt!)})`
                      : c.debt! < 0
                      ? `${c.name} (A favor: +$${formatCurrency(Math.abs(c.debt!))})`
                      : `${c.name} (Al día)`
                    : c.name;
                  return (
                    <option key={c.name} value={c.name}>
                      {label}
                    </option>
                  );
                })}
              </datalist>

              {existingDebtorFound && (
                <div className="mt-1.5 p-2 bg-blue-50 border border-blue-200 rounded-lg text-[11px] text-blue-800 flex items-center justify-between">
                  <span className="font-semibold">ℹ️ Deudor ya registrado</span>
                  <span className="font-mono font-bold">
                    Saldo:{' '}
                    {existingDebtorFound.current_debt > 0
                      ? `-$${formatCurrency(existingDebtorFound.current_debt)} (Debe)`
                      : existingDebtorFound.current_debt === 0
                      ? '$0.00 (Al día)'
                      : `+$${formatCurrency(Math.abs(existingDebtorFound.current_debt))} (A favor)`}
                  </span>
                </div>
              )}
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Monto Deuda ($)</label>
              <input
                type="number"
                step="any"
                placeholder="0.00"
                value={newDebtor.current_debt}
                onChange={(e) => setNewDebtor({ ...newDebtor, current_debt: e.target.value })}
                className="w-full text-xs border border-slate-300 rounded-lg px-3 py-2 font-mono"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Teléfono</label>
              <input
                type="text"
                placeholder="ej. +593 99 999 9999"
                value={newDebtor.phone}
                onChange={(e) => setNewDebtor({ ...newDebtor, phone: e.target.value })}
                className="w-full text-xs border border-slate-300 rounded-lg px-3 py-2"
              />
            </div>
            <div className="sm:col-span-3 flex justify-end space-x-2 pt-2">
              <button
                type="button"
                onClick={() => setIsAdding(false)}
                className="px-4 py-1.5 text-xs text-slate-600 hover:text-slate-800"
              >
                Cancelar
              </button>
              <button
                type="submit"
                className="px-5 py-1.5 bg-blue-600 text-white rounded-lg text-xs font-semibold hover:bg-blue-700"
              >
                Guardar Deudor
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Pestañas de Vista */}
      <div className="flex space-x-2 border-b border-slate-200 pb-2">
        <button
          onClick={() => setActiveTab('debtors')}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition flex items-center space-x-2 ${
            activeTab === 'debtors'
              ? 'bg-blue-600 text-white shadow-sm'
              : 'bg-white text-slate-600 hover:bg-slate-100 border border-slate-200'
          }`}
        >
          <Users className="w-4 h-4" />
          <span>Cuentas por Cobrar ({debtors.length - alDiaCount})</span>
        </button>

        <button
          onClick={() => setActiveTab('payments')}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition flex items-center space-x-2 ${
            activeTab === 'payments'
              ? 'bg-blue-600 text-white shadow-sm'
              : 'bg-white text-slate-600 hover:bg-slate-100 border border-slate-200'
          }`}
        >
          <Receipt className="w-4 h-4" />
          <span>Historial de Abonos ({allPayments.length})</span>
        </button>
      </div>

      {activeTab === 'debtors' ? (
        /* Lista de Deudores */
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-bold text-slate-900">Listado de Clientes y Deudas</h3>
              {alDiaCount > 0 && (
                <button
                  type="button"
                  onClick={() => setShowAlDia((v) => !v)}
                  className="text-[11px] font-bold px-2 py-0.5 rounded-lg border border-slate-200 bg-slate-50 text-slate-600 hover:text-slate-900 cursor-pointer"
                >
                  {showAlDia ? `Ocultar clientes al día (${alDiaCount})` : `Ver clientes al día (${alDiaCount})`}
                </button>
              )}
            </div>
            <div className="relative">
              <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400" />
              <input
                type="text"
                placeholder="Buscar cliente..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="pl-9 pr-3 py-1.5 text-xs border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-4 gap-3">
            {filteredDebtors.map((d) => (
              <div
                key={d.id}
                className="p-3 sm:p-3.5 rounded-xl border border-slate-200 hover:border-slate-300 transition flex flex-col justify-between bg-white shadow-2xs"
              >
                <div>
                  <div>
                    <h4
                      onClick={() => setSelectedClientForHistory(d.client_name)}
                      className="font-bold text-slate-900 text-sm leading-snug hover:text-blue-600 cursor-pointer flex items-center gap-1.5 break-words"
                      title="Clic para ver extracto de este cliente"
                    >
                      <span className="break-words">{d.client_name}</span>
                      <FileText className="w-3.5 h-3.5 text-blue-500 opacity-80 shrink-0" />
                    </h4>

                    <div className="mt-1.5 flex items-center">
                      <span
                        className={`font-mono font-black text-xs px-2.5 py-0.5 rounded-md inline-block ${
                          d.current_debt > 0
                            ? 'text-rose-700 bg-rose-50 border border-rose-200'
                            : d.current_debt === 0
                            ? 'text-slate-600 bg-slate-50 border border-slate-200'
                            : 'text-emerald-700 bg-emerald-50 border border-emerald-200'
                        }`}
                      >
                        {d.current_debt > 0
                          ? `-$${formatCurrency(d.current_debt)} (Debe)`
                          : d.current_debt === 0
                          ? '$0.00 (Al día)'
                          : `+$${formatCurrency(Math.abs(d.current_debt))} (A favor)`}
                      </span>
                    </div>

                    {d.phone && (
                      <p className="text-[11px] text-slate-500 mt-1.5 flex items-center space-x-1 truncate">
                        <Phone className="w-3 h-3 text-slate-400 shrink-0" />
                        <span className="truncate">{d.phone}</span>
                      </p>
                    )}
                  </div>

                  {stripManualTag(d.notes) && (
                    <div className="mt-2 p-1.5 rounded-lg contact-payment-box flex items-start space-x-1.5 text-[10px]" title={stripManualTag(d.notes)}>
                      <Wallet className="w-3 h-3 text-blue-500 mt-0.5 shrink-0" />
                      <span className="font-semibold break-words leading-tight truncate">{stripManualTag(d.notes)}</span>
                    </div>
                  )}
                </div>

                <div className="mt-2.5 pt-2 border-t border-slate-100 flex flex-wrap items-center justify-between gap-1">
                  <button
                    onClick={() => setSelectedClientForHistory(d.client_name)}
                    className="px-2 py-1 text-[11px] bg-blue-50 text-blue-700 hover:bg-blue-100 rounded-md font-semibold flex items-center space-x-1 transition cursor-pointer"
                    title="Ver extracto"
                  >
                    <FileText className="w-3 h-3 text-blue-600" />
                    <span>Historial</span>
                  </button>

                  {d.current_debt > 0 && (
                    <button
                      onClick={() => setDetailDebtor(d)}
                      className="px-2 py-1 text-[11px] bg-slate-100 text-slate-700 hover:bg-slate-200 rounded-md font-semibold flex items-center space-x-1 transition cursor-pointer"
                      title="Ver la deuda separada por fecha"
                    >
                      <CalendarClock className="w-3 h-3 text-slate-600" />
                      <span>Ver detalle</span>
                    </button>
                  )}

                  <div className="flex items-center space-x-1">
                    <button
                      onClick={() => handleOpenVoucher(d)}
                      className="px-1.5 py-1 text-[11px] bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md font-semibold flex items-center space-x-1 transition cursor-pointer"
                      title="Compartir por WhatsApp"
                    >
                      <Share2 className="w-3 h-3 text-slate-600" />
                      <span>Voucher</span>
                    </button>

                    <button
                      onClick={() => openPaymentModal(d)}
                      className="px-2 py-1 text-[11px] bg-emerald-600 hover:bg-emerald-700 text-white rounded-md font-bold flex items-center space-x-1 transition cursor-pointer shadow-2xs"
                    >
                      <ArrowDownLeft className="w-3.5 h-3.5" />
                      <span>Abonar</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => handleDeleteDebtor(d)}
                      className="p-1 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-md transition cursor-pointer"
                      title="Eliminar este deudor"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : (
        /* Historial de Abonos Registrados */
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-base font-bold text-slate-900">Historial de Abonos y Pagos Recibidos</h3>
              <p className="text-xs text-slate-500">Registro cronológico de pagos abonados a las deudas de clientes</p>
            </div>
            <span className="text-xs font-mono bg-blue-50 text-blue-700 px-3 py-1 rounded-full font-bold">
              {allPayments.length} abonos
            </span>
          </div>

          {allPayments.length === 0 ? (
            <p className="text-xs text-slate-400 italic text-center py-8">
              Aún no se han registrado abonos de clientes.
            </p>
          ) : (
            <div className="overflow-x-auto border border-slate-200 rounded-xl">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                  <tr>
                    <th className="p-3">Fecha</th>
                    <th className="p-3">Cliente</th>
                    <th className="p-3 text-right">Monto Pagado</th>
                    <th className="p-3 text-right">Descuento Deuda (USD)</th>
                    <th className="p-3">Cuenta Destino</th>
                    <th className="p-3">Observación / Tasa</th>
                    <th className="p-3 text-center whitespace-nowrap sticky right-0 bg-slate-100 z-10 border-l border-slate-200 shadow-[-4px_0_6px_-2px_rgba(0,0,0,0.06)]">
                      Acción
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {allPayments.map((pay) => {
                    const acc = accounts.find((a) => a.id === pay.account_id);
                    const isForeign = pay.currency && pay.currency !== 'USD' && pay.currency !== 'USDT';
                    return (
                      <tr key={pay.id} className="hover:bg-slate-50 group">
                        <td className="p-3 font-mono text-slate-600">{pay.date}</td>
                        <td
                          onClick={() => setSelectedClientForHistory(pay.client_name)}
                          className="p-3 font-bold text-slate-900 hover:text-blue-600 cursor-pointer flex items-center space-x-1.5"
                          title="Clic para ver historial completo del cliente"
                        >
                          <span>{pay.client_name}</span>
                          <FileText className="w-3 h-3 text-blue-500 opacity-70" />
                        </td>
                        <td className="p-3 text-right font-mono font-bold text-emerald-600 whitespace-nowrap">
                          {isForeign && pay.amount_currency !== undefined ? (
                            <span className="inline-flex items-center justify-end">
                              <span className="text-[10px] font-bold text-emerald-700 mr-1.5 px-1.5 py-0.5 bg-emerald-50 border border-emerald-200 rounded">
                                {pay.currency}
                              </span>
                              +{formatRegionalAmount(pay.amount_currency, pay.currency)}
                            </span>
                          ) : (
                            <span className="inline-flex items-center justify-end">
                              <span className="text-[10px] font-bold text-emerald-700 mr-1.5 px-1.5 py-0.5 bg-emerald-50 border border-emerald-200 rounded">
                                USD
                              </span>
                              +${formatCurrency(pay.amount)}
                            </span>
                          )}
                        </td>
                        <td className="p-3 text-right font-mono font-bold text-emerald-600 whitespace-nowrap">
                          <span className="text-[10px] font-bold text-emerald-700 mr-1 px-1.5 py-0.5 bg-emerald-50 border border-emerald-200 rounded">
                            USD
                          </span>
                          -${formatCurrency(pay.amount)}
                        </td>
                        <td className="p-3 text-slate-600">
                          {acc ? (
                            <span className="inline-flex items-center space-x-1">
                              <span className="font-semibold">{acc.name || acc.bank_name}</span>
                              <span className="text-slate-400 text-[11px]">({acc.currency})</span>
                            </span>
                          ) : (
                            <span className="text-slate-400 italic">Caja General / Sin cuenta</span>
                          )}
                        </td>
                        <td className="p-3 text-slate-500">
                          {isForeign && pay.exchange_rate ? (
                            <span className="text-[11px] font-mono text-indigo-600 block">
                              Tasa: {formatRegionalAmount(pay.exchange_rate, pay.currency)}
                            </span>
                          ) : null}
                          <span className="italic">{pay.notes || '-'}</span>
                        </td>
                        <td className="p-3 text-center font-sans sticky right-0 bg-white group-hover:bg-slate-50 z-10 border-l border-slate-100 shadow-[-4px_0_6px_-2px_rgba(0,0,0,0.06)] whitespace-nowrap">
                          <button
                            type="button"
                            onClick={async () => {
                              const ch = await openEditRecord({
                                title: 'Editar abono',
                                nameLabel: 'Cliente',
                                currentName: pay.client_name,
                                currentDate: pay.date,
                                nameOptions: knownClientNames(appMode),
                                accounts: accounts || [],
                                accountFields: [{ key: 'account_id', label: 'Cuenta donde entró', current: pay.account_id }],
                              });
                              if (!ch) return;
                              const ok = runEdit(() => {
                                if (ch.date) changeMovementDate('abono', pay.id, ch.date, effectiveMode);
                                if (ch.name || ch.account_id) {
                                  StorageService.editDebtPayment(pay.id, { client_name: ch.name, account_id: ch.account_id }, effectiveMode);
                                }
                              });
                              if (ok) onDataChange();
                            }}
                            title="Editar abono (cliente y cuenta)"
                            className="p-1.5 mr-1 text-sky-600 hover:text-white hover:bg-sky-600 rounded-lg transition-all duration-150 shadow-sm border border-sky-200 hover:border-sky-600 inline-flex items-center justify-center cursor-pointer"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeletePayment(pay)}
                            title="Eliminar abono y revertir saldo"
                            className="p-1.5 text-rose-500 hover:text-white hover:bg-rose-600 rounded-lg transition-all duration-150 shadow-sm border border-rose-200 hover:border-rose-600 inline-flex items-center justify-center cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Modal de Abono de Pago */}
      {paymentModalDebtor && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl">
            <h3 className="text-base font-bold text-slate-900 mb-1">Registrar Abono a Deuda</h3>
            <p className="text-xs text-slate-500 mb-4">
              Cliente: <span className="font-bold text-slate-800">{paymentModalDebtor.client_name}</span> •{' '}
              {paymentModalDebtor.current_debt < 0 ? (
                <span className="font-semibold text-emerald-600">
                  Saldo a favor: <span className="font-mono font-bold text-emerald-600">+${Math.abs(paymentModalDebtor.current_debt).toFixed(2)} USD</span> (Crédito disponible)
                </span>
              ) : paymentModalDebtor.current_debt > 0 ? (
                <span className="font-semibold text-rose-600">
                  Deuda pendiente: <span className="font-mono font-bold text-rose-600">${paymentModalDebtor.current_debt.toFixed(2)} USD</span>
                </span>
              ) : (
                <span className="font-semibold text-slate-500">Al día ($0.00 USD)</span>
              )}
            </p>

            <form
              onSubmit={handleApplyPayment}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.target as HTMLElement).tagName !== 'TEXTAREA') {
                  e.preventDefault();
                }
              }}
              className="space-y-3.5"
            >
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">
                  Moneda con la que paga el cliente *
                </label>
                <SearchableSelect
                  value={paymentCurrency}
                  onChange={(e) => {
                    const newCurr = e.target.value as Currency;
                    setPaymentCurrency(newCurr);
                    handleAmountCurrencyChange(paymentAmountCurrency, paymentRate, newCurr);
                  }}
                  className="w-full text-xs font-bold border border-slate-300 rounded-xl px-3 py-2 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                >
                  {availableCurrencies.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.code} - {c.name} ({c.symbol})
                    </option>
                  ))}
                </SearchableSelect>
              </div>

              {paymentCurrency !== 'USD' && paymentCurrency !== 'USDT' ? (
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 mb-1">
                        Monto en {paymentCurrency} *
                      </label>
                      <input
                        type="text"
                        inputMode="decimal"
                        placeholder="0.00"
                        value={paymentAmountCurrency}
                        onChange={(e) => handleAmountCurrencyChange(formatInputNumber(e.target.value))}
                        className="w-full text-sm font-mono border border-slate-300 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
                        required
                        autoFocus
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 mb-1">
                        Tasa de Cambio *
                      </label>
                      <input
                        type="number"
                        step="any"
                        placeholder="ej. 4150"
                        value={paymentRate}
                        onChange={(e) => handleRateChange(e.target.value)}
                        className="w-full text-sm font-mono border border-slate-300 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
                        required
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-600 mb-1">
                      Equivalente que Descuenta de la Deuda ($ USD) *
                    </label>
                    <input
                      type="text"
                      inputMode="decimal"
                      placeholder="0.00"
                      value={paymentAmount}
                      onChange={(e) => setPaymentAmount(formatInputNumber(e.target.value))}
                      className="w-full text-sm font-mono font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      required
                    />
                    <p className="text-[11px] text-slate-500 mt-1">
                      {paymentCurrency === 'EUR'
                        ? 'Fórmula: Monto EUR × Tasa = USD'
                        : `Fórmula: Monto ${paymentCurrency} ÷ Tasa = USD`}
                    </p>
                  </div>
                </div>
              ) : (
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    Monto a Abonar ($ USD) *
                  </label>
                  <input
                    type="text"
                    inputMode="decimal"
                    placeholder="0.00"
                    value={paymentAmount}
                    onChange={(e) => setPaymentAmount(formatInputNumber(e.target.value))}
                    className="w-full text-sm border border-slate-300 rounded-xl px-3 py-2 font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    required
                    autoFocus
                  />
                </div>
              )}

              <div>
                <div className="flex items-center justify-between mb-1 gap-1.5">
                  <label className="block text-xs font-semibold text-slate-600">Fecha del Abono</label>
                  <DatePinToggle
                    isPinned={pinnedDate === paymentDate}
                    onToggle={() => {
                      if (pinnedDate === paymentDate) {
                        unpinDate();
                      } else if (paymentDate) {
                        pinDate(paymentDate);
                      }
                    }}
                  />
                </div>
                <input
                  type="date"
                  value={paymentDate}
                  onChange={(e) => {
                    const next = e.target.value;
                    setPaymentDate(next);
                    if (pinnedDate && next) pinDate(next);
                  }}
                  className={`w-full text-xs border rounded-xl px-3 py-2 ${
                    pinnedDate === paymentDate ? 'border-amber-400 bg-amber-50/60 font-semibold' : 'border-slate-300'
                  }`}
                  required
                />
              </div>

              {accounts.length > 0 && (
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    Cuenta donde ingresó el dinero (Opcional)
                  </label>
                  <SearchableSelect
                    value={paymentAccountId}
                    onChange={(e) => setPaymentAccountId(e.target.value)}
                    className="w-full text-xs border border-slate-300 rounded-xl px-3 py-2 bg-white"
                  >
                    <option value="">Seleccionar cuenta para sumar saldo...</option>
                    {/* Cuentas que coinciden con la divisa del pago */}
                    {accounts.filter((a) => a.currency === paymentCurrency).length > 0 && (
                      <optgroup label={`Cuentas en ${paymentCurrency} (Recomendadas)`}>
                        {accounts
                          .filter((a) => a.currency === paymentCurrency)
                          .map((acc) => (
                            <option key={acc.id} value={acc.id}>
                              ★ {acc.name || acc.bank_name} ({acc.currency}) - Saldo: {acc.current_balance.toLocaleString()}
                            </option>
                          ))}
                      </optgroup>
                    )}
                    {/* Resto de cuentas */}
                    {accounts.filter((a) => a.currency !== paymentCurrency).length > 0 && (
                      <optgroup label="Otras Cuentas">
                        {accounts
                          .filter((a) => a.currency !== paymentCurrency)
                          .map((acc) => (
                            <option key={acc.id} value={acc.id}>
                              {acc.name || acc.bank_name} ({acc.currency}) - Saldo: {acc.current_balance.toLocaleString()}
                            </option>
                          ))}
                      </optgroup>
                    )}
                  </SearchableSelect>
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">Nota o Comprobante</label>
                <input
                  type="text"
                  placeholder="ej. Transferencia #827189 o referencia"
                  value={paymentNotes}
                  onChange={(e) => setPaymentNotes(e.target.value)}
                  className="w-full text-xs border border-slate-300 rounded-xl px-3 py-2"
                />
              </div>

              <div className="flex justify-end space-x-2 pt-2">
                <button
                  type="button"
                  onClick={() => setPaymentModalDebtor(null)}
                  className="px-4 py-2 text-xs text-slate-600 hover:text-slate-800"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 bg-emerald-600 text-white rounded-xl text-xs font-semibold hover:bg-emerald-700 shadow-sm cursor-pointer"
                >
                  Confirmar Abono
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal de Comprobante / Voucher Gráfico */}
      {voucherData && (
        <ShareVoucherModal
          data={voucherData}
          onClose={() => setVoucherData(null)}
        />
      )}

      {/* Modal de Historial Completo del Cliente */}
      {detailDebtor && (
        <DebtDetailModal
          debtor={detailDebtor}
          detalTxs={detalTxs}
          mayorTxs={mayorTxs}
          appMode={appMode}
          onClose={() => setDetailDebtor(null)}
        />
      )}

      {selectedClientForHistory && (
        <ClientHistoryModal
          isOpen={!!selectedClientForHistory}
          onClose={() => setSelectedClientForHistory(null)}
          clientName={selectedClientForHistory}
          clients={clients}
          debtors={debtors}
          detalTxs={detalTxs}
          mayorTxs={mayorTxs}
          accounts={accounts}
          onOpenAbono={(deb) => {
            setSelectedClientForHistory(null);
            openPaymentModal(deb);
          }}
          onOpenVoucher={(vData) => {
            setVoucherData(vData);
          }}
        />
      )}
    </div>
  );
}

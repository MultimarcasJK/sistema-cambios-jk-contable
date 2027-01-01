'use client';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Account, Client, Currency, Debtor } from '@/types';
import { CurrencyService } from '@/lib/currencies';
import { StorageService } from '@/lib/storage';
import { RatesService } from '@/lib/rates-service';
import { ArrowDownLeft, X } from 'lucide-react';
import { localDateStr } from '@/lib/dates';
import { getEffectiveDate, usePinnedDate } from '@/lib/pinned-date';
import { DatePinToggle } from '@/components/DatePinToggle';
import { parseFormattedNumber } from '@/lib/formatters';
import { SearchableSelect } from '@/components/SearchableSelect';
import { INCOGNITO_NAME, isIncognito } from '@/lib/incognito';
import { getUltimaCuentaAbono, setUltimaCuentaAbono } from '@/lib/ultima-cuenta-abono';
import { COBRO_MAYOR, loadViaMayorPrefs, saveViaMayorPrefs } from '@/lib/via-mayor';

interface AbonoModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  accounts: Account[];
  clients?: Client[];
  debtors?: Debtor[];
  preselectedClientName?: string;
  preselectedDebtorId?: string;
  appMode?: import('@/types').AppMode;
  sourceModule?: 'cripto' | 'regionales';
}

export function AbonoModal({
  isOpen,
  onClose,
  onSuccess,
  accounts,
  clients = [],
  debtors = [],
  preselectedClientName,
  preselectedDebtorId,
  appMode,
  sourceModule,
}: AbonoModalProps) {
  const effectiveMode = appMode || StorageService.getAppMode();
  const { pinnedDate, pinDate, unpinDate } = usePinnedDate(effectiveMode);
  const [selectedClientName, setSelectedClientName] = useState('');
  const [paymentCurrency, setPaymentCurrency] = useState<Currency>('USD');
  const [paymentAmount, setPaymentAmount] = useState('');
  const [paymentAmountCurrency, setPaymentAmountCurrency] = useState('');
  const [paymentRate, setPaymentRate] = useState('');
  const [paymentDate, setPaymentDate] = useState(() => getEffectiveDate(effectiveMode));
  const [paymentAccountId, setPaymentAccountId] = useState('');
  const [paymentNotes, setPaymentNotes] = useState('');

  const availableCurrencies = useMemo(() => CurrencyService.getCurrencies(), []);

  // "Cobrado en el Mayor" (solo en Detal): el cliente pagó en una cuenta del Mayor
  const COBRO_PREFIX = COBRO_MAYOR + ':';
  const cobroMayorAccId =
    effectiveMode === 'detal' && paymentAccountId.startsWith(COBRO_PREFIX) ? paymentAccountId.slice(COBRO_PREFIX.length) : '';
  const mayorAccounts = useMemo(
    () => (effectiveMode === 'detal' && isOpen ? StorageService.getAccounts('mayor').filter((a) => a && a.is_active !== false) : []),
    [effectiveMode, isOpen]
  );
  const detalSuppliers = useMemo(
    () => (effectiveMode === 'detal' && isOpen ? StorageService.getSuppliers('detal').filter(Boolean) : []),
    [effectiveMode, isOpen]
  );
  const mayorClients = useMemo(
    () => (effectiveMode === 'detal' && isOpen ? StorageService.getClients('mayor').filter(Boolean) : []),
    [effectiveMode, isOpen]
  );
  const [cobroSupplierId, setCobroSupplierId] = useState('');
  const [cobroMayorClient, setCobroMayorClient] = useState('');
  useEffect(() => {
    if (!cobroMayorAccId) return;
    const prefs = loadViaMayorPrefs();
    if (!cobroSupplierId) {
      const sup =
        detalSuppliers.find((s) => s.id === prefs.supplier_id) ||
        detalSuppliers.find((s) => (s.name || '').toUpperCase().includes('MAYOR'));
      if (sup) setCobroSupplierId(sup.id);
    }
    if (!cobroMayorClient) {
      const cli =
        mayorClients.find((c) => (c.name || '').toUpperCase() === (prefs.mayor_client || '').toUpperCase()) ||
        mayorClients.find((c) => (c.name || '').trim().toUpperCase() === 'BS NUEVO');
      if (cli) setCobroMayorClient(cli.name);
    }
  }, [cobroMayorAccId, detalSuppliers, mayorClients, cobroSupplierId, cobroMayorClient]);

  // Determinar el deudor o saldo actual del cliente seleccionado
  const currentDebtor = useMemo(() => {
    if (preselectedDebtorId) {
      return debtors.find((d) => d.id === preselectedDebtorId) || null;
    }
    const nameToMatch = (selectedClientName || preselectedClientName || '').trim().toUpperCase();
    if (!nameToMatch) return null;
    return debtors.find((d) => d.client_name.trim().toUpperCase() === nameToMatch) || null;
  }, [debtors, preselectedDebtorId, selectedClientName, preselectedClientName]);

  // Lista unificada de nombres de clientes para el selector
  const allClientNames = useMemo(() => {
    const set = new Set<string>();
    clients.forEach((c) => set.add(c.name.trim().toUpperCase()));
    debtors.forEach((d) => set.add(d.client_name.trim().toUpperCase()));
    return Array.from(set).sort();
  }, [clients, debtors]);

  // Limpiar el formulario solo al ABRIR el modal. Si dependiera de "currentDebtor", cada
  // sincronización automática (trae los deudores de nuevo) borraba lo que el operador escribía.
  const wasOpenRef = useRef(false);
  useEffect(() => {
    const justOpened = isOpen && !wasOpenRef.current;
    wasOpenRef.current = isOpen;
    if (justOpened) {
      setSelectedClientName(preselectedClientName || (currentDebtor ? currentDebtor.client_name : ''));
      setPaymentCurrency('USD');
      setPaymentAmount('');
      setPaymentAmountCurrency('');
      setPaymentRate('');
      setPaymentDate(getEffectiveDate(effectiveMode));
      setPaymentAccountId(getUltimaCuentaAbono(effectiveMode, accounts));
      setPaymentNotes('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, preselectedClientName, currentDebtor]);

  useEffect(() => {
    if (isOpen) {
      setPaymentDate(pinnedDate || localDateStr());
    }
  }, [pinnedDate, isOpen]);

  if (!isOpen) return null;

  // Sincronizar monto USD cuando cambia moneda, monto en moneda o tasa
  const handleAmountCurrencyChange = (val: string, rateVal?: string, curr?: Currency) => {
    setPaymentAmountCurrency(val);
    const activeCurr = curr || paymentCurrency;
    const rate = parseFormattedNumber(rateVal !== undefined ? rateVal : paymentRate);
    const qty = parseFormattedNumber(val);

    if (qty > 0 && rate > 0) {
      if (activeCurr === 'EUR') {
        setPaymentAmount((qty * rate).toFixed(2));
      } else {
        setPaymentAmount((qty / rate).toFixed(2));
      }
    }
  };

  const handleRateChange = (rateVal: string) => {
    setPaymentRate(rateVal);
    const rate = parseFormattedNumber(rateVal);
    const qty = parseFormattedNumber(paymentAmountCurrency);

    if (qty > 0 && rate > 0) {
      if (paymentCurrency === 'EUR') {
        setPaymentAmount((qty * rate).toFixed(2));
      } else {
        setPaymentAmount((qty / rate).toFixed(2));
      }
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const finalClientName = (selectedClientName || preselectedClientName || '').trim().toUpperCase();
    if (!finalClientName) {
      alert('Por favor selecciona o escribe el nombre del cliente');
      return;
    }

    const amountUsd = parseFormattedNumber(paymentAmount);
    if (isNaN(amountUsd) || amountUsd <= 0) {
      alert('Por favor ingresa un monto válido de abono');
      return;
    }

    const isForeign = paymentCurrency !== 'USD' && paymentCurrency !== 'USDT';
    const amountCurr = isForeign ? parseFormattedNumber(paymentAmountCurrency) || amountUsd : amountUsd;
    const rate = isForeign ? parseFormattedNumber(paymentRate) || 1 : 1;

    const prefix = sourceModule === 'regionales' ? '[REGIONALES] ' : sourceModule === 'cripto' ? '[CRIPTO] ' : '';
    const cleanNotes = paymentNotes.trim();
    const finalNotes = prefix ? (cleanNotes ? `${prefix}${cleanNotes}` : `${prefix}Abono / Saldo a favor recibido`) : (cleanNotes || undefined);

    if (cobroMayorAccId) {
      const mayorAcc = mayorAccounts.find((a) => a.id === cobroMayorAccId);
      const mayorCur = mayorAcc?.currency || 'USD';
      const mayorIsUsd = mayorCur === 'USD' || mayorCur === 'USDT';
      if (!mayorIsUsd && mayorCur !== paymentCurrency) {
        alert(`La cuenta del Mayor es en ${mayorCur}: elige ${mayorCur} como moneda con la que paga el cliente.`);
        return;
      }
      if (!cobroSupplierId || !cobroMayorClient.trim()) {
        alert('Elige el proveedor de Detal (el Mayor) y el cliente del Mayor (Detal).');
        return;
      }
      try {
        StorageService.addAbonoCobroMayor(
          {
            debtor_id: currentDebtor ? currentDebtor.id : 'deb-' + Date.now(),
            client_name: finalClientName,
            date: paymentDate,
            amount: amountUsd,
            currency: paymentCurrency,
            amount_currency: amountCurr,
            exchange_rate: rate,
            notes: finalNotes,
          },
          {
            supplierId: cobroSupplierId,
            mayorClientName: cobroMayorClient,
            mayorAccountId: cobroMayorAccId,
            mayorAmountCurrency: mayorIsUsd ? amountUsd : amountCurr,
          }
        );
        saveViaMayorPrefs({ ...loadViaMayorPrefs(), supplier_id: cobroSupplierId, mayor_client: cobroMayorClient });
      } catch (err) {
        if ((err as Error).name !== 'DiaCerradoError') alert((err as Error).message);
        return;
      }
    } else {
      StorageService.addDebtPayment({
        debtor_id: currentDebtor ? currentDebtor.id : 'deb-' + Date.now(),
        client_name: finalClientName,
        date: paymentDate,
        amount: amountUsd,
        currency: paymentCurrency,
        amount_currency: amountCurr,
        exchange_rate: rate,
        account_id: paymentAccountId || undefined,
        notes: finalNotes,
      }, appMode);
      setUltimaCuentaAbono(appMode, paymentAccountId);
    }

    onSuccess();
    onClose();
  };

  return (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4 z-50">
      <div className="bg-white rounded-2xl max-w-md w-full max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain p-6 shadow-2xl animate-in fade-in zoom-in-95 duration-150">
        <div className="flex items-center justify-between pb-3 border-b border-slate-100 mb-4">
          <div className="flex items-center space-x-2 text-purple-700">
            <ArrowDownLeft className="w-5 h-5" />
            <h3 className="text-base font-bold text-slate-900">Registrar Abono a Deuda</h3>
          </div>
          <button
            onClick={onClose}
            className="w-7 h-7 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center text-sm font-bold transition cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.target as HTMLElement).tagName !== 'TEXTAREA') {
              e.preventDefault();
            }
          }}
          className="space-y-3.5"
        >
          {/* Cliente */}
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1">Cliente *</label>
            {preselectedClientName ? (
              <div className="p-2.5 bg-purple-50/70 border border-purple-200 rounded-xl flex items-center justify-between">
                <div>
                  <span className="font-bold text-xs text-purple-950 block">{preselectedClientName}</span>
                  <span className="text-[10px] text-purple-700">
                    {currentDebtor && currentDebtor.current_debt > 0
                      ? `Deuda actual: $${currentDebtor.current_debt.toFixed(2)} USD`
                      : 'Sin deuda registrada previamente'}
                  </span>
                </div>
                {currentDebtor && currentDebtor.current_debt > 0 && (
                  <span className="text-xs font-black font-mono text-rose-600">
                    ${currentDebtor.current_debt.toFixed(2)}
                  </span>
                )}
              </div>
            ) : (
              <div>
                <input
                  type="text"
                  list="abono-clients-list"
                  placeholder="Escribe o selecciona cliente..."
                  value={selectedClientName}
                  onChange={(e) => setSelectedClientName(e.target.value.toUpperCase())}
                  className="w-full text-xs font-bold border border-slate-300 rounded-xl px-3 py-2 uppercase focus:outline-none focus:ring-2 focus:ring-purple-500"
                  required
                />
                <button
                  type="button"
                  onClick={() => setSelectedClientName(INCOGNITO_NAME)}
                  className={`mt-1.5 w-full text-[11px] font-bold rounded-lg px-2 py-1.5 border transition cursor-pointer ${
                    isIncognito(selectedClientName)
                      ? 'bg-amber-100 border-amber-400 text-amber-900'
                      : 'bg-amber-50 border-amber-200 text-amber-800 hover:bg-amber-100'
                  }`}
                >
                  ¿No sabes de quién es el depósito? Anótalo como {INCOGNITO_NAME}
                </button>
                {isIncognito(selectedClientName) && (
                  <p className="text-[11px] text-amber-700 mt-1">
                    La plata entra a la cuenta hoy y queda en Deudores como depósito sin identificar. Cuando aparezca el
                    cliente, un ADMIN se lo pasa con un clic, aunque este día ya esté cerrado.
                  </p>
                )}
                <datalist id="abono-clients-list">
                  {allClientNames.map((name) => {
                    const deb = debtors.find((d) => d.client_name.toUpperCase() === name);
                    return (
                      <option key={name} value={name}>
                        {deb && deb.current_debt > 0
                          ? `${name} (Debe: $${deb.current_debt.toFixed(2)})`
                          : deb && deb.current_debt < 0
                          ? `${name} (A favor: +$${Math.abs(deb.current_debt).toFixed(2)})`
                          : name}
                      </option>
                    );
                  })}
                </datalist>
                {currentDebtor && (
                  <p className={`text-[11px] font-semibold mt-1 ${
                    currentDebtor.current_debt > 0
                      ? 'text-rose-600'
                      : currentDebtor.current_debt < 0
                      ? 'text-emerald-600'
                      : 'text-slate-500'
                  }`}>
                    {currentDebtor.current_debt > 0
                      ? `Deuda actual: -$${currentDebtor.current_debt.toFixed(2)} USD`
                      : currentDebtor.current_debt < 0
                      ? `Saldo a favor actual: +$${Math.abs(currentDebtor.current_debt).toFixed(2)} USD`
                      : 'Cliente al día ($0.00)'}
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Moneda */}
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1">
              Moneda con la que paga el cliente *
            </label>
            <SearchableSelect
              value={paymentCurrency}
              onChange={(e) => {
                const newCurr = e.target.value as Currency;
                setPaymentCurrency(newCurr);
                // Por defecto, la tasa de recibir de la app (la misma del bot); se puede cambiar a mano
                const tasaApp = RatesService.tasaReciboPara(newCurr, effectiveMode);
                const nextRate = tasaApp > 0 ? String(tasaApp) : paymentRate;
                if (tasaApp > 0) setPaymentRate(nextRate);
                handleAmountCurrencyChange(paymentAmountCurrency, nextRate, newCurr);
              }}
              className="w-full text-xs font-bold border border-slate-300 rounded-xl px-3 py-2 bg-white focus:outline-none focus:ring-2 focus:ring-purple-500"
            >
              {availableCurrencies.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.code} - {c.name} ({c.symbol})
                </option>
              ))}
            </SearchableSelect>
          </div>

          {/* Montos y Tasa */}
          {paymentCurrency !== 'USD' && paymentCurrency !== 'USDT' ? (
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    Monto en {paymentCurrency} *
                  </label>
                  <input
                    type="number"
                    step="any"
                    placeholder="0.00"
                    value={paymentAmountCurrency}
                    onChange={(e) => handleAmountCurrencyChange(e.target.value)}
                    className="w-full text-sm font-mono border border-slate-300 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-purple-500 bg-white"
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
                    className="w-full text-sm font-mono border border-slate-300 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-purple-500 bg-white"
                    required
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">
                  Equivalente que Descuenta de la Deuda ($ USD) *
                </label>
                <div className="relative">
                  <span className="absolute left-3 top-2 text-xs font-bold text-slate-400">$</span>
                  <input
                    type="number"
                    step="any"
                    placeholder="0.00"
                    value={paymentAmount}
                    onChange={(e) => setPaymentAmount(e.target.value)}
                    className="w-full text-sm font-mono font-bold text-purple-700 bg-purple-50/80 border border-purple-200 rounded-lg pl-7 pr-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-purple-500"
                    required
                  />
                </div>
                <p className="text-[10px] text-slate-500 mt-1">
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
              <div className="relative">
                <span className="absolute left-3 top-2.5 text-xs font-bold text-slate-400">$</span>
                <input
                  type="number"
                  step="any"
                  placeholder="0.00"
                  value={paymentAmount}
                  onChange={(e) => setPaymentAmount(e.target.value)}
                  className="w-full text-sm border border-slate-300 rounded-xl pl-7 pr-3 py-2 font-mono font-bold focus:outline-none focus:ring-2 focus:ring-purple-500"
                  required
                  autoFocus
                />
              </div>
            </div>
          )}

          {/* Fecha */}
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

          {/* Cuenta Bancaria donde entra el dinero */}
          {accounts.length > 0 && (
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                Cuenta donde ingresó el dinero (Suma a tu saldo)
              </label>
              <SearchableSelect
                value={paymentAccountId}
                onChange={(e) => setPaymentAccountId(e.target.value)}
                className="w-full text-xs border border-slate-300 rounded-xl px-3 py-2 bg-white"
              >
                <option value="">Caja General / Sin cuenta específica...</option>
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
                {mayorAccounts.length > 0 && (
                  <optgroup label="Cobrado en el Mayor (cuentas del Mayor)">
                    {mayorAccounts.map((acc) => (
                      <option key={'cm-' + acc.id} value={COBRO_PREFIX + acc.id}>
                        MAYOR · {acc.name || acc.bank_name} ({acc.currency})
                      </option>
                    ))}
                  </optgroup>
                )}
              </SearchableSelect>
              {cobroMayorAccId && (
                <div className="mt-2 p-2 rounded-xl border border-amber-200 bg-amber-50 text-[11px] text-amber-900 space-y-1.5">
                  <p className="font-semibold">
                    Cobrado en el Mayor: no sube ninguna cuenta de Detal. Cuenta como abono al proveedor (el Mayor) y en
                    el Mayor entra el abono del cliente que representa a Detal.
                  </p>
                  <label className="block">
                    <span className="font-semibold">Proveedor en Detal (el Mayor)</span>
                    <select
                      value={cobroSupplierId}
                      onChange={(e) => setCobroSupplierId(e.target.value)}
                      className="mt-0.5 w-full border border-amber-300 rounded-lg px-2 py-1 bg-white text-slate-800"
                    >
                      <option value="">Elegir proveedor...</option>
                      {detalSuppliers.map((s) => (
                        <option key={s.id} value={s.id}>{s.name}</option>
                      ))}
                    </select>
                  </label>
                  <label className="block">
                    <span className="font-semibold">Cliente en el Mayor (Detal)</span>
                    <select
                      value={cobroMayorClient}
                      onChange={(e) => setCobroMayorClient(e.target.value)}
                      className="mt-0.5 w-full border border-amber-300 rounded-lg px-2 py-1 bg-white text-slate-800"
                    >
                      <option value="">Elegir cliente...</option>
                      {mayorClients.map((c) => (
                        <option key={c.id} value={c.name}>{c.name}</option>
                      ))}
                    </select>
                  </label>
                </div>
              )}
            </div>
          )}

          {/* Referencia o Notas */}
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1">Referencia / Comprobante / Notas</label>
            <input
              type="text"
              placeholder="ej. Transferencia #827189 o referencia bancaria"
              value={paymentNotes}
              onChange={(e) => setPaymentNotes(e.target.value)}
              className="w-full text-xs border border-slate-300 rounded-xl px-3 py-2"
            />
          </div>

          <div className="flex justify-end space-x-2 pt-2 border-t border-slate-100">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-800 cursor-pointer"
            >
              Cancelar
            </button>
            <button
              type="submit"
              className="px-5 py-2 bg-purple-600 text-white rounded-xl text-xs font-bold hover:bg-purple-700 shadow-sm transition cursor-pointer flex items-center space-x-1.5"
            >
              <ArrowDownLeft className="w-3.5 h-3.5" />
              <span>Confirmar Abono</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

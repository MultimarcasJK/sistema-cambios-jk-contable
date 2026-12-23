'use client';

import React, { useState, useMemo, useEffect } from 'react';
import { Account, TransactionDetal, Client, AppMode, RateTier } from '@/types';
import { StorageService } from '@/lib/storage';
import { anularAbono } from '@/lib/anular-abono';
import { recordTime } from '@/lib/order';
import { RatesService } from '@/lib/rates-service';
import { RateTierSelector } from '@/components/RateTierSelector';
import { AbonoModal } from '@/components/AbonoModal';
import { parseFormattedNumber, formatCurrency, formatRateDisplay, formatInputNumber } from '@/lib/formatters';
import { Coins, Search, CheckCircle, Trash2, Pencil, ArrowDownLeft, Sparkles, RefreshCw, CalendarClock } from 'lucide-react';
import { useAuth } from '@/lib/auth-context';
import { localDateStr } from '@/lib/dates';
import { usePinnedDate } from '@/lib/pinned-date';
import { DatePinToggle } from '@/components/DatePinToggle';
import { changeMovementDate } from '@/lib/date-shift';
import { BulkDateShiftModal } from '@/components/BulkDateShiftModal';
import { knownClientNames, openEditRecord, runEdit } from '@/components/EditRecordModal';
import { SearchableSelect } from '@/components/SearchableSelect';
import { isDarkFor } from '@/lib/theme';


const HISTORY_PAGE_SIZE = 100;

interface DetalProps {
  accounts: Account[];
  clients: Client[];
  detalTxs: TransactionDetal[];
  onDataChange: () => void;
  appMode?: AppMode;
  onSyncRates?: () => Promise<void>;
  isSyncingRates?: boolean;
  lastRatesSync?: string | null;
}

export function DetalView({
  accounts,
  clients,
  detalTxs,
  onDataChange,
  appMode = 'detal',
  onSyncRates,
  isSyncingRates,
  lastRatesSync,
}: DetalProps) {
  const { isAdmin } = useAuth();
  const todayStr = localDateStr();
  const { pinnedDate, pinDate, unpinDate, effectiveDate } = usePinnedDate(appMode);
  const [rateTier, setRateTier] = useState<RateTier>('normal');
  const [ratesVersion, setRatesVersion] = useState(0);

  useEffect(() => {
    const handleUpdate = () => setRatesVersion((v) => v + 1);
    window.addEventListener('cambiosjk_rates_updated', handleUpdate);
    return () => window.removeEventListener('cambiosjk_rates_updated', handleUpdate);
  }, []);

  useEffect(() => {
    setRateTier('normal');
  }, [appMode]);

  const officialUsdtRate = useMemo(
    () => RatesService.getRateInfo('USDT', appMode, rateTier),
    [appMode, rateTier, ratesVersion]
  );

  useEffect(() => {
    if (officialUsdtRate) {
      setFormData((prev) => {
        if (!prev.sell_price) {
          return {
            ...prev,
            buy_price: prev.buy_price || officialUsdtRate.costRate.toString(),
            sell_price: prev.sell_price || officialUsdtRate.sellRate.toString(),
          };
        }
        return prev;
      });
    }
  }, [officialUsdtRate]);

  const [feeMode, setFeeMode] = useState<'fixed' | 'percent'>('fixed');
  const [feePercent, setFeePercent] = useState<string>('');

  const [formData, setFormData] = useState({
    date: effectiveDate,
    client_name: '',
    client_id: '',
    usdt_amount: '',
    sell_price: '',
    buy_price: '',
    received_account_id: 'POR_COBRAR',
    amount_received: '',
    paid_account_id: '',
    bank_fee: '0',
    client_fee: '',
    is_vip: false,
    reference: '',
    notes: '',
  });

  const [searchTerm, setSearchTerm] = useState('');
  const [filterPaidAcc, setFilterPaidAcc] = useState('');
  const [filterRecvAcc, setFilterRecvAcc] = useState('');
  const [filterDate, setFilterDate] = useState('');
  const [isAbonoModalOpen, setIsAbonoModalOpen] = useState(false);
  const [isBulkDateOpen, setIsBulkDateOpen] = useState(false);

  useEffect(() => {
    setFormData((prev) => ({
      ...prev,
      date: pinnedDate || localDateStr(),
    }));
  }, [pinnedDate]);

  const handleClientSelect = (name: string) => {
    const matched = clients.find((c) => c.name.toUpperCase() === name.toUpperCase());
    if (matched) {
      setFormData((prev) => ({
        ...prev,
        client_name: matched.name,
        client_id: matched.id,
      }));
    } else {
      setFormData((prev) => ({
        ...prev,
        client_name: name,
        client_id: '',
      }));
    }
  };

  const calculations = useMemo(() => {
    const qty = parseFormattedNumber(formData.usdt_amount);
    const sell = parseFormattedNumber(formData.sell_price);
    const buy = parseFormattedNumber(formData.buy_price);

    // Total a Cobrar = Cantidad USDT / Precio de Venta
    // Costo de Compra = Cantidad USDT / Precio de Compra
    const totalToPay = sell > 0 ? qty / sell : 0;
    const cost = buy > 0 ? qty / buy : 0;

    const pct = parseFloat(feePercent) || 0;
    const effectiveFee = feeMode === 'percent'
      ? (totalToPay > 0 ? (totalToPay * pct) / 100 : 0)
      : (parseFormattedNumber(formData.bank_fee) || 0);

    // Comisión al cliente (ej. $1 en tasa VIP): se suma a lo que debe pagar y a la ganancia
    const clientFee = qty > 0 && sell > 0 ? (parseFormattedNumber(formData.client_fee) || 0) : 0;

    // Ganancia = Total a Cobrar - Costo - Comisión Banco + Comisión al cliente
    const rawProfit = qty > 0 && sell > 0 && buy > 0 ? totalToPay - cost - effectiveFee + clientFee : 0;
    const profitUsd = Number(rawProfit.toFixed(4));

    return {
      totalToPay: Number((totalToPay + clientFee).toFixed(2)),
      effectiveFee: Number(effectiveFee.toFixed(4)),
      clientFee,
      profitUsd,
    };
  }, [formData.usdt_amount, formData.sell_price, formData.buy_price, formData.bank_fee, formData.client_fee, feeMode, feePercent]);

  const handleDeleteTx = async (id: string) => {
    if (confirm('¿Deseas eliminar esta transacción de CRIPTO/DOLAR? Si generó deuda o movió saldos, se revertirá automáticamente.')) {
      await StorageService.deleteTransactionDetal(id, appMode);
      onDataChange();
    }
  };

  const handleSetFullPayment = () => {
    if (formData.received_account_id === 'POR_COBRAR') {
      const firstAcc = accounts.find((a) => a.currency === 'USD') || accounts[0];
      setFormData((prev) => ({
        ...prev,
        received_account_id: firstAcc ? firstAcc.id : '',
        amount_received: formatCurrency(calculations.totalToPay),
      }));
    } else {
      setFormData((prev) => ({
        ...prev,
        amount_received: formatCurrency(calculations.totalToPay),
      }));
    }
  };

  const handleSelectRateTier = (tier: RateTier) => {
    const wasVip = rateTier === 'vip';
    setRateTier(tier);
    const nextInfo = RatesService.getRateInfo('USDT', appMode, tier);
    setFormData((prev) => {
      const currentFee = parseFormattedNumber(prev.client_fee) || 0;
      const vipFeeVal = nextInfo.vipFee || 1;
      let nextVip = prev.is_vip;
      let nextFee = prev.client_fee;
      if (tier === 'vip') {
        nextVip = true;
        nextFee = String(vipFeeVal);
      } else if (wasVip) {
        nextVip = false;
        if (currentFee === vipFeeVal || currentFee === 1) nextFee = '';
      }
      return {
        ...prev,
        buy_price: nextInfo.costRate.toString(),
        sell_price: nextInfo.sellRate.toString(),
        is_vip: nextVip,
        client_fee: nextFee,
      };
    });
  };

  const handleApplyOfficialRate = () => {
    if (officialUsdtRate) {
      setFormData((prev) => ({
        ...prev,
        buy_price: officialUsdtRate.costRate.toString(),
        sell_price: officialUsdtRate.sellRate.toString(),
      }));
    }
  };

  const handleToggleVip = () => {
    if (appMode === 'detal' && officialUsdtRate.hasVip) {
      handleSelectRateTier(formData.is_vip ? 'normal' : 'vip');
      return;
    }
    setFormData((prev) => {
      const turningOn = !prev.is_vip;
      const fee = parseFormattedNumber(prev.client_fee) || 0;
      const defaultFee = officialUsdtRate.vipFee || 1;
      return {
        ...prev,
        is_vip: turningOn,
        client_fee: turningOn
          ? (fee > 0 ? prev.client_fee : String(defaultFee))
          : (fee === defaultFee || fee === 1 ? '' : prev.client_fee),
      };
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const qty = parseFormattedNumber(formData.usdt_amount);
    const sell = parseFormattedNumber(formData.sell_price);
    const buy = parseFormattedNumber(formData.buy_price);

    if (!formData.client_name || qty <= 0 || sell <= 0) {
      alert('Por favor complete los campos obligatorios: Cliente, Cantidad válida y Precio de Venta');
      return;
    }

    const fee = calculations.effectiveFee;
    const total = calculations.totalToPay;

    const isPorCobrar = formData.received_account_id === 'POR_COBRAR' || !formData.received_account_id;
    const received = isPorCobrar ? 0 : parseFormattedNumber(formData.amount_received);

    const paymentStatus: 'PAGADO' | 'PARCIAL' | 'PENDIENTE' =
      received >= total && total > 0 ? 'PAGADO' : received > 0 ? 'PARCIAL' : 'PENDIENTE';

    const clientExists = clients.some(
      (c) => c.name.toUpperCase() === formData.client_name.trim().toUpperCase()
    );
    if (!clientExists) {
      StorageService.addClient({
        name: formData.client_name.trim().toUpperCase(),
      }, appMode);
    }

    StorageService.addTransactionDetal({
      date: formData.date,
      client_name: formData.client_name.trim().toUpperCase(),
      client_id: formData.client_id || undefined,
      usdt_amount: qty,
      sell_price: sell,
      buy_price: buy,
      total_to_pay: total,
      received_account_id: isPorCobrar ? 'POR_COBRAR' : formData.received_account_id,
      amount_received: received,
      payment_status: paymentStatus,
      paid_account_id: formData.paid_account_id || undefined,
      bank_fee: fee,
      fee_percent: feeMode === 'percent' ? (parseFloat(feePercent) || undefined) : undefined,
      client_fee: calculations.clientFee > 0 ? calculations.clientFee : undefined,
      is_vip: formData.is_vip || undefined,
      profit_usd: calculations.profitUsd,
      reference: formData.reference,
      notes: formData.notes,
    }, appMode);

    setFormData((prev) => ({
      date: prev.date,
      client_name: '',
      client_id: '',
      usdt_amount: '',
      sell_price: prev.sell_price,
      buy_price: prev.buy_price,
      received_account_id: 'POR_COBRAR',
      amount_received: '',
      paid_account_id: prev.paid_account_id,
      bank_fee: '0',
      client_fee: '',
      is_vip: false,
      reference: '',
      notes: '',
    }));
    setFeePercent('');

    onDataChange();
  };

  const filteredTxs = useMemo(() => {
    return detalTxs.filter((tx) => {
      const matchSearch =
        tx.client_name.toLowerCase().includes(searchTerm.toLowerCase()) ||
        (tx.reference && tx.reference.toLowerCase().includes(searchTerm.toLowerCase()));
      const matchDate = filterDate ? tx.date === filterDate : true;
      const matchPaid = filterPaidAcc ? tx.paid_account_id === filterPaidAcc : true;
      const matchRecv = filterRecvAcc ? (tx.received_account_id || 'POR_COBRAR') === filterRecvAcc : true;
      return matchSearch && matchDate && matchPaid && matchRecv;
    });
  }, [detalTxs, searchTerm, filterDate, filterPaidAcc, filterRecvAcc]);

  const allPayments = useMemo(() => {
    const all = StorageService.getDebtPayments(appMode);
    return all.filter((p) => {
      const notes = (p.notes || '').toUpperCase();
      if (notes.includes('[REGIONALES]')) return false;
      const client = p.client_name.trim().toUpperCase();
      if (['LIZANDRO', 'MONICA', 'MARIA CANELONES'].includes(client)) return false;
      return notes.includes('[CRIPTO]') || p.currency === 'USDT';
    });
  }, [detalTxs, accounts, appMode]);

  type DetalRowItem =
    | { type: 'tx'; data: TransactionDetal; date: string; timestamp: number }
    | { type: 'abono'; data: import('@/types').DebtPayment; date: string; timestamp: number };

  const combinedDetalItems = useMemo(() => {
    const list: DetalRowItem[] = [
      ...detalTxs.map((tx) => ({
        type: 'tx' as const,
        data: tx,
        date: tx.date,
        timestamp: recordTime(tx),
      })),
      ...allPayments.map((pay) => ({
        type: 'abono' as const,
        data: pay,
        date: pay.date,
        timestamp: recordTime(pay),
      })),
    ];

    list.sort((a, b) => {
      if (b.date !== a.date) return b.date.localeCompare(a.date);
      return b.timestamp - a.timestamp;
    });

    return list.filter((item) => {
      const search = searchTerm.toLowerCase();
      const name = item.data.client_name.toLowerCase();
      const matchSearch =
        name.includes(search) ||
        ('reference' in item.data && item.data.reference?.toLowerCase().includes(search)) ||
        ('notes' in item.data && item.data.notes?.toLowerCase().includes(search));
      const matchDate = filterDate ? item.date === filterDate : true;
      // Las filas de abono no tienen cuenta de salida; su "recibido por" es la cuenta del abono
      const matchPaid = filterPaidAcc
        ? item.type === 'tx' && item.data.paid_account_id === filterPaidAcc
        : true;
      const recvId =
        item.type === 'tx' ? item.data.received_account_id || 'POR_COBRAR' : item.data.account_id || '';
      const matchRecv = filterRecvAcc ? recvId === filterRecvAcc : true;
      return matchSearch && matchDate && matchPaid && matchRecv;
    });
  }, [detalTxs, allPayments, searchTerm, filterDate, filterPaidAcc, filterRecvAcc]);

  // Historial por páginas: mostrar solo las más recientes para que la pantalla no se ponga lenta.
  // Los filtros y la búsqueda siguen revisando todo el historial; los totales no cambian.
  const [visibleCount, setVisibleCount] = useState(HISTORY_PAGE_SIZE);
  useEffect(() => setVisibleCount(HISTORY_PAGE_SIZE), [searchTerm, filterDate, filterPaidAcc, filterRecvAcc]);
  const visibleItems = useMemo(() => combinedDetalItems.slice(0, visibleCount), [combinedDetalItems, visibleCount]);

  const totalVolumeFiltered = useMemo(() => {
    return filteredTxs.reduce((sum, tx) => sum + tx.usdt_amount, 0);
  }, [filteredTxs]);

  const totalProfitFiltered = useMemo(() => {
    return filteredTxs.reduce((sum, tx) => sum + tx.profit_usd, 0);
  }, [filteredTxs]);

  return (
    <div className="space-y-6">
      {/* Formulario de Registro */}
      <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100">
          <div className="flex items-center space-x-2">
            <Coins className="w-5 h-5 text-emerald-600" />
            <div>
              <h2 className="text-base font-bold text-slate-900">Registrar Venta: Cripto / Dólar</h2>
              <p className="text-xs text-slate-500">Separación de Debe Pagar y Abonos reales (Modelo Excel)</p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setIsAbonoModalOpen(true)}
            className="flex items-center space-x-1.5 bg-purple-600 hover:bg-purple-700 text-white font-bold text-xs px-3.5 py-2 rounded-xl transition shadow-sm cursor-pointer self-start sm:self-auto"
          >
            <ArrowDownLeft className="w-4 h-4" />
            <span>↙ Registrar Abono / Saldo a Favor</span>
          </button>
        </div>

        {/* Banner Tasa Oficial Cambios JK */}
        {officialUsdtRate && (() => {
          const isDark = isDarkFor(appMode);
          return (
            <div className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3 rounded-xl text-xs shadow-sm ${
              isDark
                ? 'bg-slate-800/90 border border-slate-700 text-white'
                : 'bg-emerald-50/80 border border-emerald-300 text-slate-900'
            }`}>
              <div className="flex flex-wrap items-center gap-2">
                <div className={`flex items-center space-x-1.5 font-bold ${isDark ? 'text-white' : 'text-black'}`}>
                  <Sparkles className={`w-4 h-4 flex-shrink-0 ${isDark ? 'text-emerald-400' : 'text-emerald-600'}`} />
                  <span>
                    Tasa Oficial App JK ({isDark ? 'MAYOR' : 'DETAL'}):
                  </span>
                </div>
                <div className={`flex flex-wrap items-center gap-2 ${isDark ? 'text-slate-200' : 'text-black'}`}>
                  <span>
                    Venta: <strong className={`font-mono font-bold ${isDark ? 'text-emerald-400' : 'text-emerald-700'}`}>{officialUsdtRate.sellRate}</strong> | 
                    Costo: <strong className={`font-mono font-bold ${isDark ? 'text-slate-200' : 'text-black'}`}>{officialUsdtRate.costRate}</strong>{' '}
                    {officialUsdtRate.provider && (
                      <span className={`text-[11px] ${isDark ? 'text-slate-400' : 'text-slate-600'}`}>({officialUsdtRate.provider})</span>
                    )}
                  </span>
                  {lastRatesSync && (
                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-md ${
                      isDark ? 'bg-slate-900 text-emerald-400 border border-slate-700' : 'bg-emerald-100 text-emerald-800'
                    }`}>
                      ● En vivo {new Date(lastRatesSync).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </span>
                  )}
                  <RateTierSelector
                    rateInfo={officialUsdtRate}
                    appMode={appMode}
                    selectedTier={rateTier}
                    onSelectTier={handleSelectRateTier}
                    isDark={isDark}
                  />
                </div>
              </div>
              <div className="flex items-center space-x-2 shrink-0 self-start sm:self-auto">
                {onSyncRates && (
                  <button
                    type="button"
                    onClick={onSyncRates}
                    disabled={isSyncingRates}
                    className={`flex items-center space-x-1 font-semibold px-2.5 py-1.5 rounded-lg text-[11px] transition cursor-pointer shadow-2xs ${
                      isDark
                        ? 'bg-slate-700 hover:bg-slate-600 text-slate-200 hover:text-white border border-slate-600'
                        : 'bg-white hover:bg-emerald-50 text-slate-700 hover:text-emerald-800 border border-slate-200'
                    }`}
                    title="Sincronizar tasas frescas desde Google Sheets / App"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isSyncingRates ? 'animate-spin text-emerald-400' : 'text-slate-500'}`} />
                    <span>{isSyncingRates ? 'Sincronizando...' : 'Actualizar Ahora'}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleApplyOfficialRate}
                  className="flex items-center space-x-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold px-3 py-1.5 rounded-lg transition shadow-xs cursor-pointer text-xs"
                >
                  <span>Aplicar Tasa Oficial ({officialUsdtRate.sellRate})</span>
                </button>
              </div>
            </div>
          );
        })()}

        <form
          onSubmit={handleSubmit}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.target as HTMLElement).tagName !== 'TEXTAREA') {
              e.preventDefault();
            }
          }}
          className="space-y-4"
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
            <div>
              <div className="flex items-center justify-between h-6 mb-1 gap-1.5">
                <label className="text-xs font-semibold text-slate-600 whitespace-nowrap">Fecha</label>
                <DatePinToggle
                  isPinned={pinnedDate === formData.date}
                  onToggle={() => {
                    if (pinnedDate === formData.date) {
                      unpinDate();
                    } else if (formData.date) {
                      pinDate(formData.date);
                    }
                  }}
                />
              </div>
              <input
                type="date"
                value={formData.date}
                onChange={(e) => {
                  const next = e.target.value;
                  setFormData({ ...formData, date: next });
                  if (pinnedDate && next) pinDate(next);
                }}
                className={`w-full text-xs border rounded-xl px-3 py-2 ${
                  pinnedDate === formData.date ? 'border-amber-400 bg-amber-50/60 font-semibold' : 'border-slate-300'
                }`}
                required
              />
            </div>

            <div>
              <label className="flex items-center h-6 text-xs font-semibold text-slate-600 mb-1 whitespace-nowrap">Cliente *</label>
              <input
                type="text"
                list="clients-list-detal"
                placeholder="Escribe o selecciona cliente..."
                value={formData.client_name}
                onChange={(e) => handleClientSelect(e.target.value)}
                className="w-full text-xs font-bold border border-slate-300 rounded-xl px-3 py-2 uppercase"
                required
              />
              <datalist id="clients-list-detal">
                {clients.map((c) => (
                  <option key={c.id} value={c.name}>
                    {c.identification ? `${c.name} (${c.identification})` : c.name}
                  </option>
                ))}
              </datalist>
            </div>

            <div>
              <label className="flex items-center h-6 text-xs font-semibold text-slate-600 mb-1 whitespace-nowrap">Cantidad MONEDA / USDT *</label>
              <input
                type="text"
                inputMode="decimal"
                placeholder="0.00"
                value={formData.usdt_amount}
                onChange={(e) => setFormData({ ...formData, usdt_amount: formatInputNumber(e.target.value) })}
                className="w-full text-xs font-mono font-bold border border-slate-300 rounded-xl px-3 py-2"
                required
              />
            </div>

            <div>
              <label className="flex items-center h-6 text-xs font-semibold text-slate-600 mb-1 whitespace-nowrap">Precio de Venta (Tasa) *</label>
              <input
                type="number"
                step="any"
                placeholder="ej. 1.0204"
                value={formData.sell_price}
                onChange={(e) => setFormData({ ...formData, sell_price: e.target.value })}
                className="w-full text-xs font-mono border border-slate-300 rounded-xl px-3 py-2"
                required
              />
            </div>

            <div>
              <label className="flex items-center h-6 text-xs font-semibold text-slate-600 mb-1 whitespace-nowrap">Precio de Compra (Costo)</label>
              <input
                type="number"
                step="any"
                placeholder="ej. 1.005"
                value={formData.buy_price}
                onChange={(e) => setFormData({ ...formData, buy_price: e.target.value })}
                className="w-full text-xs font-mono border border-slate-300 rounded-xl px-3 py-2"
              />
            </div>

            <div>
              <label className="flex items-center h-6 text-xs font-semibold text-slate-600 mb-1 whitespace-nowrap">Pagado Por (Wallet Origen)</label>
              <SearchableSelect
                value={formData.paid_account_id}
                onChange={(e) => setFormData({ ...formData, paid_account_id: e.target.value })}
                className="w-full text-xs border border-slate-300 rounded-xl px-3 py-2 bg-white"
              >
                <option value="">Seleccionar wallet / cuenta de egreso...</option>
                {accounts.filter((a) => a.currency === 'USDT' || a.type === 'wallet').length > 0 && (
                  <optgroup label="Wallets / Cuentas USDT (Recomendadas)">
                    {accounts
                      .filter((a) => a.currency === 'USDT' || a.type === 'wallet')
                      .map((acc) => (
                        <option key={acc.id} value={acc.id}>
                          ★ {acc.name || acc.bank_name} ({acc.currency}) - Saldo: {acc.current_balance.toLocaleString()}
                        </option>
                      ))}
                  </optgroup>
                )}
                {accounts.filter((a) => a.currency !== 'USDT' && a.type !== 'wallet').length > 0 && (
                  <optgroup label="Otras Cuentas">
                    {accounts
                      .filter((a) => a.currency !== 'USDT' && a.type !== 'wallet')
                      .map((acc) => (
                        <option key={acc.id} value={acc.id}>
                          {acc.name || acc.bank_name} ({acc.currency}) - Saldo: {acc.current_balance.toLocaleString()}
                        </option>
                      ))}
                  </optgroup>
                )}
              </SearchableSelect>
            </div>

            <div>
              <label className="flex items-center h-6 text-xs font-semibold text-slate-600 mb-1 whitespace-nowrap">
                Recibido Por (Cuenta de Ingreso)
              </label>
              <SearchableSelect
                value={formData.received_account_id}
                onChange={(e) => {
                  const val = e.target.value;
                  setFormData((prev) => ({
                    ...prev,
                    received_account_id: val,
                    amount_received: val === 'POR_COBRAR' ? '0' : prev.amount_received,
                  }));
                }}
                className={`w-full text-xs font-bold border rounded-xl px-3 py-2 bg-white ${
                  formData.received_account_id === 'POR_COBRAR'
                    ? 'text-rose-700 border-rose-300 bg-rose-50/50'
                    : 'border-slate-300'
                }`}
              >
                <option value="POR_COBRAR">🔴 POR COBRAR (Pendiente / Crédito)</option>
                {Array.from(new Set(accounts.map((a) => a.currency))).map((curr) => (
                  <optgroup key={curr} label={`Cuentas en ${curr}`}>
                    {accounts
                      .filter((a) => a.currency === curr)
                      .map((acc) => (
                        <option key={acc.id} value={acc.id}>
                          {acc.name || acc.bank_name} ({acc.currency}) - Saldo: {acc.current_balance.toLocaleString()}
                        </option>
                      ))}
                  </optgroup>
                ))}
              </SearchableSelect>
            </div>

            <div>
              <div className="flex items-center justify-between h-6 mb-1 gap-2 whitespace-nowrap">
                <label className="block min-w-0 truncate text-xs font-semibold text-slate-600">
                  Cantidad Abonada ($ USD)
                </label>
                {formData.received_account_id !== 'POR_COBRAR' && calculations.totalToPay > 0 && (
                  <button
                    type="button"
                    onClick={handleSetFullPayment}
                    className="text-[10px] font-bold text-emerald-600 hover:underline cursor-pointer"
                  >
                    100% Cobrado
                  </button>
                )}
              </div>
              <input
                type="text"
                inputMode="decimal"
                placeholder="0.00 (Dejar en 0 si está por cobrar)"
                disabled={formData.received_account_id === 'POR_COBRAR'}
                value={formData.received_account_id === 'POR_COBRAR' ? '0' : formData.amount_received}
                onChange={(e) => setFormData({ ...formData, amount_received: formatInputNumber(e.target.value) })}
                className={`w-full text-xs font-mono font-bold border rounded-xl px-3 py-2 ${
                  formData.received_account_id === 'POR_COBRAR'
                    ? 'bg-slate-100 text-slate-400 border-slate-200'
                    : 'border-slate-300'
                }`}
              />
            </div>

            <div>
              <div className="flex items-center justify-between h-6 mb-1 gap-2 whitespace-nowrap">
                <label className="block min-w-0 truncate text-xs font-semibold text-slate-600">
                  Comisión Banco {feeMode === 'fixed' ? '($)' : '(%)'}
                </label>
                <div className="inline-flex rounded-lg bg-slate-100 p-0.5 text-[11px] font-bold border border-slate-200">
                  <button
                    type="button"
                    onClick={() => setFeeMode('fixed')}
                    className={`px-2 py-0.5 rounded-md transition cursor-pointer ${
                      feeMode === 'fixed'
                        ? 'bg-blue-600 text-white shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                    title="Monto fijo en USD ($)"
                  >
                    $
                  </button>
                  <button
                    type="button"
                    onClick={() => setFeeMode('percent')}
                    className={`px-2 py-0.5 rounded-md transition cursor-pointer ${
                      feeMode === 'percent'
                        ? 'bg-blue-600 text-white shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                    title="Porcentaje (%)"
                  >
                    %
                  </button>
                </div>
              </div>
              <div className="relative">
                <input
                  type="number"
                  step="any"
                  placeholder={feeMode === 'fixed' ? '0.00' : 'ej. 1.0'}
                  value={feeMode === 'fixed' ? formData.bank_fee : feePercent}
                  onChange={(e) => {
                    if (feeMode === 'fixed') {
                      setFormData({ ...formData, bank_fee: e.target.value });
                    } else {
                      setFeePercent(e.target.value);
                    }
                  }}
                  className="w-full text-xs border border-slate-300 rounded-xl px-3 py-2 font-mono pr-8"
                />
                <span className="absolute right-3 top-2 text-xs font-bold text-slate-400">
                  {feeMode === 'fixed' ? '$' : '%'}
                </span>
              </div>
              {calculations.effectiveFee > 0 && (
                <div className="bg-blue-50 border border-blue-200 rounded-lg p-2 mt-1.5 space-y-0.5 text-[11px]">
                  <p className="text-blue-700 font-semibold">
                    Comisión: {feeMode === 'percent' ? `${feePercent}% (-$${calculations.effectiveFee.toFixed(2)} USD)` : `-$${calculations.effectiveFee.toFixed(2)} USD`} (descontado de ganancia)
                  </p>
                  {parseFloat(formData.usdt_amount) > 0 && (
                    <p className="text-blue-950 font-black">
                      Débito total wallet salida: -{(parseFloat(formData.usdt_amount) + calculations.effectiveFee).toFixed(2)} USDT
                    </p>
                  )}
                </div>
              )}
            </div>

            <div>
              <div className="flex items-center justify-between h-6 mb-1 gap-2 whitespace-nowrap">
                <label className="block min-w-0 truncate text-xs font-semibold text-slate-600">
                  Comisión al Cliente ($)
                </label>
                <button
                  type="button"
                  onClick={handleToggleVip}
                  className={`px-2 py-0.5 rounded-md text-[11px] font-bold border transition cursor-pointer ${
                    formData.is_vip
                      ? 'bg-amber-400 text-amber-950 border-amber-500 shadow-xs'
                      : 'bg-slate-100 text-slate-600 border-slate-200 hover:text-slate-900'
                  }`}
                  title="Venta con tasa VIP: cobra $1 de comisión al cliente (puedes cambiar el monto)"
                >
                  {formData.is_vip ? '★ VIP' : '☆ VIP'}
                </button>
              </div>
              <div className="relative">
                <input
                  type="number"
                  step="any"
                  placeholder="0.00"
                  value={formData.client_fee}
                  onChange={(e) => setFormData({ ...formData, client_fee: e.target.value })}
                  className="w-full text-xs border border-slate-300 rounded-xl px-3 py-2 font-mono pr-8"
                />
                <span className="absolute right-3 top-2 text-xs font-bold text-slate-400">$</span>
              </div>
              {calculations.clientFee > 0 && (
                <p className="text-[11px] text-emerald-700 font-semibold mt-1.5">
                  +${calculations.clientFee.toFixed(2)} USD sumado a lo que debe pagar y a la ganancia
                </p>
              )}
            </div>

            <div>
              <label className="flex items-center h-6 text-xs font-semibold text-slate-600 mb-1 whitespace-nowrap">Referencia</label>
              <input
                type="text"
                placeholder="ej. #1409 o comprobante"
                value={formData.reference}
                onChange={(e) => setFormData({ ...formData, reference: e.target.value })}
                className="w-full text-xs border border-slate-300 rounded-xl px-3 py-2"
              />
            </div>

            <div>
              <label className="flex items-center h-6 text-xs font-semibold text-slate-600 mb-1 whitespace-nowrap">Notas / Observaciones</label>
              <input
                type="text"
                placeholder="Condiciones, acuerdo de pago..."
                value={formData.notes}
                onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
                className="w-full text-xs border border-slate-300 rounded-xl px-3 py-2"
              />
            </div>
          </div>

          {/* Caja de Cálculos */}
          <div className="bg-slate-50 p-4 rounded-xl border border-slate-200 flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center space-x-6">
              <div>
                <span className="text-xs text-slate-500 block">DEBE PAGAR (Valor Venta)</span>
                <span className="text-xl font-bold font-mono text-slate-900">
                  ${calculations.totalToPay.toLocaleString('en-US', { minimumFractionDigits: 2 })} USD
                </span>
              </div>
              <div>
                <span className="text-xs text-slate-500 block">Estado de Cobro</span>
                <span
                  className={`text-xs font-bold px-2 py-0.5 rounded-full inline-block mt-1 ${
                    formData.received_account_id === 'POR_COBRAR' || (!formData.amount_received && formData.amount_received !== '0') || parseFloat(formData.amount_received) === 0
                      ? 'bg-rose-100 text-rose-700 border border-rose-200'
                      : parseFloat(formData.amount_received) >= calculations.totalToPay
                      ? 'bg-emerald-100 text-emerald-700 border border-emerald-200'
                      : 'bg-amber-100 text-amber-700 border border-amber-200'
                  }`}
                >
                  {formData.received_account_id === 'POR_COBRAR' || (!formData.amount_received && formData.amount_received !== '0') || parseFloat(formData.amount_received) === 0
                    ? '🔴 Por Cobrar (Genera Deuda)'
                    : parseFloat(formData.amount_received) >= calculations.totalToPay
                    ? '🟢 Cobrado al 100%'
                    : `🟡 Cobro Parcial ($${formData.amount_received})`}
                </span>
              </div>
              {isAdmin && (
                <div>
                  <span className="text-xs text-slate-500 block">Ganancia Neta</span>
                  <span
                    className={`text-lg font-black font-mono ${
                      calculations.profitUsd >= 0 ? 'text-emerald-600' : 'text-rose-600'
                    }`}
                  >
                    {calculations.profitUsd >= 0 ? '+' : '-'}${formatCurrency(Math.abs(calculations.profitUsd))} USD
                  </span>
                </div>
              )}
            </div>

            <button
              type="submit"
              className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs px-6 py-2.5 rounded-xl shadow-sm transition flex items-center space-x-2 ml-auto cursor-pointer"
            >
              <CheckCircle className="w-4 h-4" />
              <span>GUARDAR VENTA</span>
            </button>
          </div>
        </form>
      </div>

      {/* Historial */}
      <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-bold text-slate-900">Historial de Ventas CRIPTO / DÓLAR</h3>
            <p className="text-xs text-slate-500">
              {filteredTxs.length} registros • Volumen: {totalVolumeFiltered.toFixed(2)} USDT •
              Ganancia Total: ${totalProfitFiltered.toFixed(2)}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isAdmin && (
              <button
                type="button"
                onClick={() => setIsBulkDateOpen(true)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-bold bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-300 transition cursor-pointer"
                title="Cambiar fecha de varios abonos o ventas a la vez"
              >
                <CalendarClock className="w-3.5 h-3.5 text-amber-600" />
                <span>Mover fecha en lote</span>
              </button>
            )}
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
            <SearchableSelect
              value={filterPaidAcc}
              onChange={(e) => setFilterPaidAcc(e.target.value)}
              title="Filtrar por cuenta de salida"
              className="px-2 py-1.5 text-xs border border-slate-300 rounded-lg max-w-[150px] focus:outline-none focus:ring-1 focus:ring-blue-500"
            >
              <option value="">Cuenta salida: todas</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name || a.bank_name} · {a.currency}
                </option>
              ))}
            </SearchableSelect>
            <SearchableSelect
              value={filterRecvAcc}
              onChange={(e) => setFilterRecvAcc(e.target.value)}
              title="Filtrar por cuenta donde se recibió"
              className="px-2 py-1.5 text-xs border border-slate-300 rounded-lg max-w-[150px] focus:outline-none focus:ring-1 focus:ring-blue-500"
            >
              <option value="">Recibido por: todas</option>
              <option value="POR_COBRAR">Por Cobrar</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name || a.bank_name} · {a.currency}
                </option>
              ))}
            </SearchableSelect>
            <input
              type="date"
              value={filterDate}
              onChange={(e) => setFilterDate(e.target.value)}
              className="px-2 py-1.5 text-xs border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
            {(filterDate || filterPaidAcc || filterRecvAcc) && (
              <button
                onClick={() => {
                  setFilterDate('');
                  setFilterPaidAcc('');
                  setFilterRecvAcc('');
                }}
                className="text-xs text-blue-600 hover:underline cursor-pointer"
              >
                Limpiar
              </button>
            )}
          </div>
        </div>

        <div className="overflow-x-auto border border-slate-200 rounded-xl">
          <table className="w-full text-left text-xs text-slate-600 min-w-[1050px]">
            <thead className="bg-slate-50 text-slate-700 font-semibold border-b border-slate-200 uppercase text-[11px]">
              <tr>
                <th className="py-2.5 px-3">Fecha</th>
                <th className="py-2.5 px-3">Cliente</th>
                <th className="py-2.5 px-3 text-right">Cantidad MONEDA</th>
                <th className="py-2.5 px-3 text-right">Comisión</th>
                <th className="py-2.5 px-3 text-right">Tasa Venta</th>
                <th className="py-2.5 px-3 text-right">Debe Pagar ($)</th>
                <th className="py-2.5 px-3 text-right">Abonado / Cobrado</th>
                <th className="py-2.5 px-3">Estado</th>
                {isAdmin && <th className="py-2.5 px-3 text-right">Ganancia ($)</th>}
                <th className="py-2.5 px-3">Recibido Por</th>
                {isAdmin && (
                  <th className="py-2.5 px-3 text-center sticky right-0 bg-slate-100 z-10 border-l border-slate-200 shadow-[-4px_0_6px_-2px_rgba(0,0,0,0.06)]">
                    Acción
                  </th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-mono">
              {combinedDetalItems.length === 0 ? (
                <tr>
                  <td colSpan={isAdmin ? 11 : 9} className="py-8 text-center text-slate-400 font-sans">
                    No se encontraron registros ni abonos de CRIPTO/DOLAR.
                  </td>
                </tr>
              ) : (
                visibleItems.map((item) => {
                  if (item.type === 'tx') {
                    const tx = item.data;
                    const recvAcc = accounts.find((a) => a.id === tx.received_account_id);
                    const isPaid = tx.payment_status === 'PAGADO';
                    const isPartial = tx.payment_status === 'PARCIAL';
                    const isPorCobrar = tx.received_account_id === 'POR_COBRAR' || tx.payment_status === 'PENDIENTE' || (!isPaid && !isPartial);
                    const amountAbonado = isPaid ? tx.total_to_pay : (tx.amount_received || 0);

                    return (
                      <tr key={tx.id} className="group hover:bg-slate-50 transition">
                        <td className="py-2.5 px-3 text-slate-500 font-sans">{tx.date}</td>
                        <td className="py-2.5 px-3 font-semibold font-sans text-slate-800">
                          {tx.client_name}
                          {tx.is_vip && (
                            <span className="ml-1.5 text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300">
                              ★ VIP
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right font-bold text-slate-900 whitespace-nowrap">
                          <span className="text-[10px] font-bold text-indigo-700 mr-1.5 px-1.5 py-0.5 bg-indigo-50 border border-indigo-200 rounded">
                            USDT
                          </span>
                          {formatCurrency(tx.usdt_amount)}
                          {tx.bank_fee > 0 && (
                            <span className="block text-[10px] text-rose-500 font-sans font-normal">
                              (Debitado: -{formatCurrency(tx.usdt_amount + tx.bank_fee)})
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right text-slate-600 font-sans whitespace-nowrap">
                          {(tx.client_fee || 0) > 0 && (
                            <span className="block text-[10px] font-bold text-emerald-700" title="Comisión cobrada al cliente">
                              +${formatCurrency(tx.client_fee || 0)} cliente
                            </span>
                          )}
                          {tx.bank_fee > 0 ? (
                            <span>
                              {tx.fee_percent ? (
                                <span className="font-bold text-purple-700 mr-1">{tx.fee_percent}%</span>
                              ) : null}
                              <span className="font-mono text-slate-700 font-bold">
                                (${formatCurrency(tx.bank_fee)})
                              </span>
                            </span>
                          ) : (tx.client_fee || 0) > 0 ? null : (
                            <span className="text-slate-400">-</span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right text-slate-600 font-mono">{formatRateDisplay(tx.sell_price)}</td>
                        <td className="py-2.5 px-3 text-right font-black text-slate-900 whitespace-nowrap">
                          ${formatCurrency(tx.total_to_pay)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-bold text-slate-700 whitespace-nowrap">
                          ${formatCurrency(amountAbonado)}
                        </td>
                        <td className="py-2.5 px-3 font-sans">
                          {isPaid ? (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-700">
                              Pagado
                            </span>
                          ) : isPartial ? (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-700">
                              Parcial
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-700">
                              Por Cobrar
                            </span>
                          )}
                        </td>
                        {isAdmin && (
                          <td
                            className={`py-2.5 px-3 text-right font-bold whitespace-nowrap ${
                              tx.profit_usd < 0
                                ? 'text-rose-600'
                                : 'text-emerald-600'
                            }`}
                          >
                            {tx.profit_usd > 0
                              ? `+$${formatCurrency(tx.profit_usd)}`
                              : tx.profit_usd < 0
                              ? `-$${formatCurrency(Math.abs(tx.profit_usd))}`
                              : `$0.00`}
                            {tx.bank_fee > 0 && (
                              <span className="block text-[10px] text-slate-400 font-sans font-normal">
                                (Comisión: -${formatCurrency(tx.bank_fee)})
                              </span>
                            )}
                          </td>
                        )}
                        <td className="py-2.5 px-3 font-sans text-slate-500 truncate max-w-[140px]">
                          {isPorCobrar ? (
                            <span className="text-rose-600 font-semibold text-[11px]">Por Cobrar</span>
                          ) : recvAcc ? (
                            recvAcc.name || recvAcc.bank_name
                          ) : (
                            '-'
                          )}
                        </td>
                        {isAdmin && (
                          <td className="py-2.5 px-3 text-center font-sans sticky right-0 bg-white group-hover:bg-slate-50 z-10 border-l border-slate-100 shadow-[-4px_0_6px_-2px_rgba(0,0,0,0.06)] whitespace-nowrap">
                            <button
                              onClick={async () => {
                                const ch = await openEditRecord({
                                  title: 'Editar venta',
                                  nameLabel: 'Cliente',
                                  currentName: tx.client_name,
                                  currentDate: tx.date,
                                  nameOptions: knownClientNames(appMode),
                                  accounts: accounts,
                                  accountFields: [
                                    { key: 'paid_account_id', label: 'Cuenta de Salida', current: tx.paid_account_id },
                                    {
                                      key: 'received_account_id',
                                      label: 'Recibido Por',
                                      current: tx.received_account_id,
                                      lockedReason:
                                        !tx.received_account_id || tx.received_account_id === 'POR_COBRAR'
                                          ? 'Por Cobrar: registra un abono para cobrarla.'
                                          : undefined,
                                    },
                                  ],
                                });
                                if (!ch) return;
                                const ok = runEdit(() => {
                                  if (ch.date) changeMovementDate('venta_detal', tx.id, ch.date, appMode);
                                  if (ch.name || ch.paid_account_id || ch.received_account_id) {
                                    StorageService.editTransactionDetal(
                                      tx.id,
                                      { client_name: ch.name, paid_account_id: ch.paid_account_id, received_account_id: ch.received_account_id },
                                      appMode
                                    );
                                  }
                                });
                                if (ok) onDataChange();
                              }}
                              title="Editar venta (cliente y cuentas)"
                              className="p-1.5 mr-1 bg-sky-50 hover:bg-sky-100 text-sky-600 hover:text-sky-700 rounded-lg transition cursor-pointer inline-flex items-center justify-center shadow-2xs"
                            >
                              <Pencil className="w-4 h-4 text-sky-600" />
                            </button>
                            <button
                              onClick={() => handleDeleteTx(tx.id)}
                              title="Eliminar operación"
                              className="p-1.5 bg-rose-50 hover:bg-rose-100 text-rose-600 hover:text-rose-700 rounded-lg transition cursor-pointer inline-flex items-center justify-center shadow-2xs"
                            >
                              <Trash2 className="w-4 h-4 text-rose-600" />
                            </button>
                          </td>
                        )}
                      </tr>
                    );
                  }

                  // Fila de Abono / Saldo a Favor
                  const pay = item.data;
                  const recvAcc = accounts.find((a) => a.id === pay.account_id);

                  return (
                    <tr key={`abono-${pay.id}`} className="group hover:bg-slate-50 transition">
                      <td className="py-2.5 px-3 text-slate-500 font-sans">{pay.date}</td>
                      <td className="py-2.5 px-3 font-semibold font-sans text-slate-800">
                        <div className="flex items-center space-x-1.5">
                          <span>{pay.client_name}</span>
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                            Abono
                          </span>
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-bold text-slate-900 whitespace-nowrap">
                        <span className="text-[10px] font-bold text-slate-600 mr-1.5 px-1.5 py-0.5 bg-slate-100 border border-slate-200 rounded">
                          {pay.currency || 'USD'}
                        </span>
                        {formatCurrency(pay.amount_currency || pay.amount)}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-400 font-sans">-</td>
                      <td className="py-2.5 px-3 text-right text-slate-400 font-mono">-</td>
                      <td className="py-2.5 px-3 text-right text-slate-400 font-mono">-</td>
                      <td className="py-2.5 px-3 text-right font-bold text-emerald-600 whitespace-nowrap">
                        +${formatCurrency(pay.amount)}
                      </td>
                      <td className="py-2.5 px-3 font-sans">
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 inline-flex items-center space-x-1">
                          <ArrowDownLeft className="w-3 h-3" />
                          <span>Abono Recibido</span>
                        </span>
                      </td>
                      {isAdmin && (
                        <td className="py-2.5 px-3 text-right text-slate-400 font-mono">
                          $0.00
                        </td>
                      )}
                      <td className="py-2.5 px-3 font-sans text-slate-600 truncate max-w-[140px]">
                        {recvAcc ? recvAcc.name || recvAcc.bank_name : pay.account_id || 'Caja / Banco'}
                      </td>
                      {isAdmin && (
                        <td className="py-2.5 px-3 text-center font-sans sticky right-0 bg-white group-hover:bg-slate-50 z-10 border-l border-slate-100 shadow-[-4px_0_6px_-2px_rgba(0,0,0,0.06)] whitespace-nowrap">
                          <button
                            onClick={async () => {
                              const ch = await openEditRecord({
                                title: 'Editar abono',
                                nameLabel: 'Cliente',
                                currentName: pay.client_name,
                                currentDate: pay.date,
                                nameOptions: knownClientNames(appMode),
                                accounts: accounts,
                                accountFields: [{ key: 'account_id', label: 'Cuenta donde entró', current: pay.account_id }],
                              });
                              if (!ch) return;
                              const ok = runEdit(() => {
                                if (ch.date) changeMovementDate('abono', pay.id, ch.date, appMode);
                                if (ch.name || ch.account_id) {
                                  StorageService.editDebtPayment(pay.id, { client_name: ch.name, account_id: ch.account_id }, appMode);
                                }
                              });
                              if (ok) onDataChange();
                            }}
                            title="Editar abono (cliente y cuenta)"
                            className="p-1.5 mr-1 bg-sky-50 hover:bg-sky-100 text-sky-600 hover:text-sky-700 rounded-lg transition cursor-pointer inline-flex items-center justify-center shadow-2xs"
                          >
                            <Pencil className="w-4 h-4 text-sky-600" />
                          </button>
                          <button
                            onClick={async () => {
                              if (await anularAbono(pay, appMode)) onDataChange();
                            }}
                            title="Eliminar abono"
                            className="p-1.5 bg-rose-50 hover:bg-rose-100 text-rose-600 hover:text-rose-700 rounded-lg transition cursor-pointer inline-flex items-center justify-center shadow-2xs"
                          >
                            <Trash2 className="w-4 h-4 text-rose-600" />
                          </button>
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        {combinedDetalItems.length > visibleCount && (
          <div className="flex flex-col sm:flex-row items-center justify-center gap-2 pt-1">
            <span className="text-xs text-slate-500">
              Mostrando {visibleCount} de {combinedDetalItems.length}
            </span>
            <button
              type="button"
              onClick={() => setVisibleCount((n) => n + HISTORY_PAGE_SIZE)}
              className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 cursor-pointer"
            >
              Mostrar {Math.min(HISTORY_PAGE_SIZE, combinedDetalItems.length - visibleCount)} más
            </button>
            <button
              type="button"
              onClick={() => setVisibleCount(combinedDetalItems.length)}
              className="px-3 py-1.5 text-xs font-semibold rounded-lg text-slate-500 hover:text-slate-700 cursor-pointer"
            >
              Mostrar todo
            </button>
          </div>
        )}
      </div>

      {/* Modal de Abono Independiente */}
      <AbonoModal
        isOpen={isAbonoModalOpen}
        onClose={() => setIsAbonoModalOpen(false)}
        onSuccess={onDataChange}
        accounts={accounts}
        clients={clients}
        debtors={StorageService.getDebtors(appMode)}
        appMode={appMode}
        sourceModule="cripto"
      />

      <BulkDateShiftModal
        isOpen={isBulkDateOpen}
        onClose={() => setIsBulkDateOpen(false)}
        appMode={appMode}
        onSuccess={onDataChange}
      />
    </div>
  );
}

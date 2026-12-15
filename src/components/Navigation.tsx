'use client';

import React from 'react';
import {
  LayoutDashboard,
  Coins,
  TrendingUp,
  Truck,
  ArrowLeftRight,
  Receipt,
  Wallet,
  CalendarCheck2,
  Users,
  UserCheck,
  Briefcase,
  BookOpen,
  Send,
  BarChart3,
  CreditCard,
} from 'lucide-react';

import { useAuth } from '@/lib/auth-context';
import { isDarkFor } from '@/lib/theme';

export type TabKey =
  | 'dashboard'
  | 'detal'
  | 'mayor'
  | 'suppliers'
  | 'transfers'
  | 'expenses'
  | 'payroll'
  | 'accounts'
  | 'closures'
  | 'clients'
  | 'debtors'
  | 'ledger'
  | 'remesas'
  | 'analisis'
  | 'prestamos';

interface NavProps {
  activeTab: TabKey;
  onSelectTab: (tab: TabKey) => void;
  appMode?: 'detal' | 'mayor';
}

export function Navigation({ activeTab, onSelectTab, appMode = 'detal' }: NavProps) {
  const { isAdmin, profile } = useAuth();
  const isDark = isDarkFor(appMode);
  const modoPermitido = profile?.modo_permitido || 'ambos';

  // Orden del menú en dos grupos, como en el ejemplo: primero el trabajo del día y luego la contabilidad.
  const allTabs = [
    // Menú principal
    { key: 'dashboard' as TabKey, label: 'Panel', icon: LayoutDashboard, group: 'principal' },
    { key: 'mayor' as TabKey, label: 'Ventas', icon: TrendingUp, group: 'principal' },
    { key: 'remesas' as TabKey, label: 'Remesas', icon: Send, group: 'principal' },
    { key: 'clients' as TabKey, label: 'Clientes', icon: UserCheck, group: 'principal' },
    { key: 'debtors' as TabKey, label: 'Deudores', icon: Users, group: 'principal' },
    { key: 'suppliers' as TabKey, label: 'Proveedores', icon: Truck, group: 'principal' },
    // Contabilidad
    { key: 'accounts' as TabKey, label: 'Cuentas', icon: Wallet, group: 'contabilidad' },
    { key: 'transfers' as TabKey, label: 'Cambio Saldos', icon: ArrowLeftRight, group: 'contabilidad' },
    { key: 'closures' as TabKey, label: 'Cierre', icon: CalendarCheck2, adminOnly: true, group: 'contabilidad' },
    { key: 'expenses' as TabKey, label: 'Ingresos/Gastos', icon: Receipt, group: 'contabilidad' },
    { key: 'payroll' as TabKey, label: 'Nómina y Servicios', icon: Briefcase, group: 'contabilidad' },
    { key: 'prestamos' as TabKey, label: 'Préstamos y TDC', icon: CreditCard, adminOnly: true, group: 'contabilidad' },
    { key: 'analisis' as TabKey, label: 'Dashboard', icon: BarChart3, adminOnly: true, group: 'contabilidad' },
    { key: 'ledger' as TabKey, label: 'Contabilidad', icon: BookOpen, adminOnly: true, group: 'contabilidad' },
  ];

  const groups = [
    { id: 'principal', title: 'Menú Principal' },
    { id: 'contabilidad', title: 'Contabilidad' },
  ];

  const tabs = allTabs.filter((t) => {
    if (t.adminOnly && !isAdmin) return false;
    return true;
  });

  return (
    <>
      {/* Barra lateral para PC */}
      <aside className={`hidden md:flex flex-col w-60 border-r p-3 space-y-1 min-h-[calc(100vh-61px)] transition-colors duration-300 ${
        isDark
          ? 'bg-[#0d1b2e] border-slate-700/60'
          : 'bg-white border-slate-200'
      }`}>
        {groups.map((g, gi) => (
          <div key={g.id} className={gi > 0 ? 'pt-4 space-y-1' : 'space-y-1'}>
            <div className={`px-3 py-2 text-xs font-semibold uppercase tracking-wider ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
              {g.title}
            </div>
            {tabs.filter((t) => t.group === g.id).map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.key;
              return (
                <button
                  key={tab.key}
                  onClick={() => onSelectTab(tab.key)}
                  className={`flex items-center space-x-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-colors text-left w-full ${
                    isActive
                      ? 'bg-emerald-600 text-white shadow-sm shadow-emerald-500/30 font-semibold'
                      : isDark
                        ? 'text-slate-400 hover:bg-slate-700/50 hover:text-slate-100'
                        : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  <Icon className={`w-4 h-4 ${isActive ? 'text-white' : isDark ? 'text-slate-500' : 'text-slate-500'}`} />
                  <span className="truncate">{tab.label}</span>
                </button>
              );
            })}
          </div>
        ))}
      </aside>

      {/* Barra de navegación inferior móvil */}
      <nav className={`md:hidden fixed bottom-0 left-0 right-0 border-t z-40 px-1 py-1 shadow-lg overflow-x-auto transition-colors duration-300 ${
        isDark
          ? 'bg-[#0d1b2e] border-slate-700'
          : 'bg-white border-slate-200'
      }`}>
        <div className="flex items-center justify-around min-w-[500px]">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.key;
            return (
              <button
                key={tab.key}
                onClick={() => onSelectTab(tab.key)}
                className={`flex flex-col items-center justify-center py-1 px-2 rounded-lg text-[10px] font-medium transition ${
                  isActive
                    ? isDark
                      ? 'text-emerald-400 bg-emerald-900/30 font-bold'
                      : 'text-emerald-600 bg-emerald-50 font-bold'
                    : isDark
                      ? 'text-slate-500'
                      : 'text-slate-500'
                }`}
              >
                <Icon className="w-4 h-4 mb-0.5" />
                <span className="truncate max-w-[70px]">{tab.label}</span>
              </button>
            );
          })}
        </div>
      </nav>
    </>
  );
}

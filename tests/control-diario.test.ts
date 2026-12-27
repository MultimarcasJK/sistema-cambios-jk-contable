import { describe, it, expect } from 'vitest';
import {
  calcularControlDiario,
  DEFAULT_META_CONTROL_DIARIO,
  esGastoDeudaBancaria,
  rangoSemanaActual,
} from '@/lib/control-diario';
import { Expense, Prestamo, Remesa, TransactionDetal, TransactionMayor } from '@/types';

const txDetal = (date: string, total: number, profit: number): TransactionDetal => ({
  id: `d-${date}-${total}`,
  date,
  client_name: 'CLIENTE DETAL',
  usdt_amount: total,
  sell_price: 1,
  buy_price: 1,
  total_to_pay: total,
  amount_received: total,
  profit_usd: profit,
  bank_fee: 0,
});

const txMayor = (date: string, total: number, profit: number): TransactionMayor => ({
  id: `m-${date}-${total}`,
  date,
  client_name: 'CLIENTE MAYOR',
  amount_ves: 1000,
  buy_price: 1,
  sell_price: 1,
  total_to_pay: total,
  commission: 0,
  profit_usd: profit,
});

const exp = (
  id: string,
  date: string,
  amountUsd: number,
  type: 'egreso' | 'ingreso',
  concept: string,
  description = ''
): Expense => ({
  id,
  date,
  type,
  description,
  amount: amountUsd,
  currency: 'USD',
  concept,
  amount_usd: amountUsd,
});

const prestamoBase = (p: Partial<Prestamo>): Prestamo => ({
  id: 'p-1',
  name: 'Crédito',
  tipo: 'banco',
  currency: 'USD',
  saldo_inicial: 1000,
  fecha_inicio: '2026-09-01',
  cuota: 100,
  dia_pago: 15,
  movimientos: [],
  is_active: true,
  created_at: '2026-09-01T12:00:00.000Z',
  updated_at: '2026-09-01T12:00:00.000Z',
  ...p,
});

const vacio = { detalTxs: [], mayorTxs: [], remesas: [] as Remesa[], expenses: [] };

describe('control-diario: rango semanal', () => {
  it('calcula lunes→domingo para lunes, mitad de semana y domingo', () => {
    expect(rangoSemanaActual('2026-12-14')).toEqual({
      lunes: '2026-12-14',
      domingo: '2026-12-20',
      diasTranscurridos: 1,
    });
    expect(rangoSemanaActual('2026-12-18')).toEqual({
      lunes: '2026-12-14',
      domingo: '2026-12-20',
      diasTranscurridos: 5,
    });
    expect(rangoSemanaActual('2026-12-20')).toEqual({
      lunes: '2026-12-14',
      domingo: '2026-12-20',
      diasTranscurridos: 7,
    });
  });
});

describe('control-diario: clasificación de egresos', () => {
  it('identifica pagos de crédito e intereses sin confundirlos con gasto operativo', () => {
    expect(esGastoDeudaBancaria({ concept: 'CREDITOS: TERRALORD', description: '' })).toBe(true);
    expect(esGastoDeudaBancaria({ concept: 'INTERESES: TDC', description: '' })).toBe(true);
    expect(esGastoDeudaBancaria({ concept: 'OTRO', description: '[PAGO CRÉDITO] Terralord' })).toBe(true);
    expect(esGastoDeudaBancaria({ concept: 'OTRO', description: '[PAGO CREDITO] Captiva' })).toBe(true);
    expect(esGastoDeudaBancaria({ concept: 'OTRO', description: '[INTERESES] Banco' })).toBe(true);
    expect(esGastoDeudaBancaria({ concept: 'NÓMINA', description: 'Pago semanal' })).toBe(false);
    expect(esGastoDeudaBancaria({ concept: 'DINERO APARTE', description: 'Retiro' })).toBe(false);
  });
});

describe('control-diario: consolidación, alcancía y semáforos', () => {
  it('consolida Detal + Mayor, separa DINERO APARTE y pagos de créditos', () => {
    const res = calcularControlDiario(
      {
        detal: {
          detalTxs: [txDetal('2026-12-18', 1000, 80)],
          mayorTxs: [],
          remesas: [],
          expenses: [
            exp('e1', '2026-12-18', 30, 'egreso', 'ALQUILER CUENTA'),
            exp('e2', '2026-12-17', 200, 'egreso', 'DINERO APARTE', 'Salida socio'),
            exp('e3', '2026-12-17', 50, 'ingreso', 'DINERO APARTE', 'Retorno parcial'),
          ],
        },
        mayor: {
          detalTxs: [],
          mayorTxs: [
            txMayor('2026-12-18', 10000, 150), // hoy: 1.50%
            txMayor('2026-12-15', 20000, 200), // esta semana
          ],
          remesas: [],
          expenses: [
            exp('e4', '2026-12-18', 608.05, 'egreso', 'CREDITOS: TERRALORD', '[PAGO CRÉDITO] Terralord'),
            exp('e5', '2026-12-15', 100, 'egreso', 'NÓMINA', 'Pago semanal'),
          ],
        },
        proveedoresDeudaUsd: 17939,
        prestamos: [],
      },
      '2026-12-18',
      DEFAULT_META_CONTROL_DIARIO
    );

    // Hoy: Detal 80 + Mayor 150 = 230 brutos >= meta 217.86 (verde)
    expect(res.gananciaDetalHoy).toBe(80);
    expect(res.gananciaMayorHoy).toBe(150);
    expect(res.gananciaBrutaHoy).toBe(230);
    expect(res.metaBrutaDiaria).toBe(217.86);
    expect(res.semaforoHoy).toBe('verde');
    expect(res.faltaGananciaHoy).toBe(0);

    // Egresos hoy: solo 30 operativos; 608.05 va a pagosDeudaHoy
    expect(res.gastosOperativosHoy).toBe(30);
    expect(res.pagosDeudaHoy).toBe(608.05);
    expect(res.netoOperativoHoy).toBe(200);

    // Alcancía: reserva fijos diaria = 80/7 = 11.43, resto a deudas = 188.57
    expect(res.totalGuardarHoy).toBe(200);
    expect(res.apartarFijosHoy).toBe(11.43);
    expect(res.apartarDeudasHoy).toBe(188.57);
    expect(res.capitalProveedoresIntocable).toBe(17939);

    // Semana: gastos operativos = 30 + 100 = 130 (no incluye 608.05 ni dinero aparte)
    expect(res.gastosOperativosSemana).toBe(130);
    expect(res.pagosDeudaSemana).toBe(608.05);
    expect(res.fugaAparteSemana).toBe(150); // 200 salida - 50 entrada
    // Como hay fugaAparteSemana > 0, semáforo de gastos pasa a 'amarillo'
    expect(res.semaforoGastos).toBe('amarillo');
    expect(res.gananciaBrutaSemana).toBe(430);
    expect(res.libreSemana).toBe(300);
    expect(res.disponibleEnBoteSemana).toBe(-308.05);
  });

  it('usa márgenes de respaldo si no hay volumen y calcula cuánto falta vender', () => {
    const res = calcularControlDiario(
      { detal: vacio, mayor: vacio, proveedoresDeudaUsd: 0, prestamos: [] },
      '2026-12-18',
      DEFAULT_META_CONTROL_DIARIO
    );

    expect(res.margenes.detalEsEstimado).toBe(true);
    expect(res.margenes.mayorEsEstimado).toBe(true);
    expect(res.margenes.detalPct).toBe(7.19);
    expect(res.margenes.mayorPct).toBe(0.93);
    expect(res.semaforoHoy).toBe('rojo');
    expect(res.faltaGananciaHoy).toBe(217.86);
    expect(res.faltaVenderSoloMayorUsd).toBeCloseTo(217.86 / 0.0093, 1);
    expect(res.faltaVenderSoloDetalUsd).toBeCloseTo(217.86 / 0.0719, 1);
    expect(res.totalGuardarHoy).toBe(0);
  });

  it('marca semáforo rojo si los gastos operativos superan el tope semanal', () => {
    const res = calcularControlDiario(
      {
        detal: vacio,
        mayor: {
          ...vacio,
          expenses: [exp('e1', '2026-12-18', 550, 'egreso', 'GASTO PERSONAL')],
        },
        proveedoresDeudaUsd: 0,
        prestamos: [],
      },
      '2026-12-18',
      DEFAULT_META_CONTROL_DIARIO
    );

    expect(res.semaforoGastos).toBe('rojo');
    expect(res.excesoGastoSemana).toBe(25);
  });

  it('ordena cuotas prioritarias por atrasadas desc, vencida, tasa desc y fecha asc', () => {
    const prestamos: Prestamo[] = [
      prestamoBase({ id: 'p-pend', name: 'Pendiente', dia_pago: 25, pendiente_desde: '2026-12', tasa_anual: 15 }),
      prestamoBase({ id: 'p-1v-baja', name: '1 vencida baja', dia_pago: 10, pendiente_desde: '2026-12', tasa_anual: 15.6 }),
      prestamoBase({ id: 'p-1v-alta', name: '1 vencida alta', dia_pago: 10, pendiente_desde: '2026-12', tasa_anual: 30.88 }),
      prestamoBase({ id: 'p-3v', name: '3 vencidas', dia_pago: 15, pendiente_desde: '2026-10', tasa_anual: 15.6 }),
      prestamoBase({ id: 'p-saldado', name: 'Saldado', saldo_inicial: 0 }),
    ];

    const res = calcularControlDiario(
      { detal: vacio, mayor: vacio, proveedoresDeudaUsd: 0, prestamos },
      '2026-12-18',
      DEFAULT_META_CONTROL_DIARIO
    );

    expect(res.cuotasPrioritarias.map((c) => c.id)).toEqual([
      'p-3v',
      'p-1v-alta',
      'p-1v-baja',
      'p-pend',
    ]);
    expect(res.cuotasPrioritarias[0].atrasadasCount).toBe(3);
  });
});

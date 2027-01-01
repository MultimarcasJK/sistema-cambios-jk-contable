import { describe, expect, it } from 'vitest';
import { RatesService } from '@/lib/rates-service';

describe('tasa de recibir para abonos', () => {
  it('usa la Tasa Recibo con el margen de cada modo', () => {
    const entry = RatesService.findRateEntry('COP')!;
    expect(RatesService.tasaReciboPara('COP', 'detal')).toBeCloseTo(RatesService.calcularTasaRecibo(entry, 'detal'), 4);
    expect(RatesService.tasaReciboPara('COP', 'mayor')).toBeCloseTo(RatesService.calcularTasaRecibo(entry, 'mayor'), 4);
    expect(RatesService.tasaReciboPara('COP', 'detal')).toBeGreaterThan(0);
  });

  it('no propone tasa para dólares, USDT ni euros', () => {
    expect(RatesService.tasaReciboPara('USD')).toBe(0);
    expect(RatesService.tasaReciboPara('USDT')).toBe(0);
    expect(RatesService.tasaReciboPara('EUR')).toBe(0);
  });
});

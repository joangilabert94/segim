import { describe, expect, it } from 'vitest';
import type { Session } from '../src/models';
import { lastDeload } from '../src/services/stats';
import { addMonths, kindsByDay, monthGrid, monthOf } from '../src/services/calendar';

const session = (date: string, extra: Partial<Session> = {}): Session => ({
  id: `${date}-${JSON.stringify(extra)}`,
  date,
  dayName: 'Push',
  status: 'completed',
  entries: [],
  ...extra,
});

describe('calendario del historial', () => {
  it('coloca el mes en semanas de lunes a domingo', () => {
    // El 1 de diciembre de 2026 es martes.
    const december = monthGrid('2026-12');
    expect(december.slice(0, 3)).toEqual([null, '2026-12-01', '2026-12-02']);
    expect(december.filter(Boolean)).toHaveLength(31);
    expect(december.length % 7).toBe(0);
    // Noviembre empieza en domingo: seis huecos antes.
    expect(monthGrid('2026-11').indexOf('2026-11-01')).toBe(6);
  });

  it('febrero encaja sin huecos y en bisiesto tiene 29 días', () => {
    expect(monthGrid('2027-02')).toHaveLength(28);
    expect(monthGrid('2028-02').filter(Boolean)).toHaveLength(29);
  });

  it('cambia de mes pasando de año', () => {
    expect(addMonths('2026-12', 1)).toBe('2027-01');
    expect(addMonths('2027-01', -1)).toBe('2026-12');
    expect(monthOf('2026-12-22')).toBe('2026-12');
  });

  it('un punto por tipo y día, con carga antes que descarga', () => {
    const days = kindsByDay([
      session('2026-12-20', { deload: true }),
      session('2026-12-20'),
      session('2026-12-20', { id: 'otra' }),
      session('2026-12-21', { deload: true }),
    ]);
    expect(days.get('2026-12-20')).toEqual(['load', 'deload']);
    expect(days.get('2026-12-21')).toEqual(['deload']);
    expect(days.has('2026-12-22')).toBe(false);
  });

  it('la sesión en curso no cuenta como día entrenado', () => {
    expect(kindsByDay([session('2026-12-22', { status: 'in-progress' })]).size).toBe(0);
  });
});

describe('semanas desde la última descarga', () => {
  const today = '2026-12-22';
  const deload = (date: string, extra: Partial<Session> = {}) =>
    session(date, { deload: true, ...extra });

  it('cuenta semanas completas desde la más reciente, sin depender del orden', () => {
    expect(lastDeload([deload('2026-11-03'), session('2026-12-20'), deload('2026-11-24')], today)).toEqual({
      date: '2026-11-24',
      weeks: 4,
    });
    expect(lastDeload([deload('2026-12-16')], today)?.weeks).toBe(0);
    expect(lastDeload([deload('2026-12-15')], today)?.weeks).toBe(1);
  });

  it('no cuenta las que están en curso ni las de fecha futura', () => {
    expect(
      lastDeload([deload(today, { status: 'in-progress' }), deload('2026-12-30')], today),
    ).toBeUndefined();
    expect(lastDeload([session('2026-12-20')], today)).toBeUndefined();
  });
});

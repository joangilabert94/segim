import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PerformedSet, PlannedSet, Routine, Session } from '../src/models';
import { deepClone } from '../src/models';
import { findEntry, findPreviousSession, normalizeName } from '../src/services/previousSession';
import { prefillFromHistory } from '../src/services/prefill';
import { buildSessionFromDay } from '../src/services/session';
import {
  bestOverallForExercise,
  bestSetsForExercise,
  mergeWithBest,
  recentSince,
  setHistoryForExercise,
  suggestFromHistory,
} from '../src/services/bestResults';
import { cloneRoutine } from '../src/services/cloneRoutine';
import { suggestDay } from '../src/services/suggestDay';
import { routineSpan, sessionsInLast, streak, volumeOf } from '../src/services/stats';
import {
  fmtRelative,
  fmtReps,
  fmtWeight,
  fmtWeightInput,
  parseRepsFixed,
  parseWeight,
  parseRepsRange,
  plural,
  todayISO,
} from '../src/services/format';

function makeSession(over: Partial<Session>): Session {
  return {
    id: 's1',
    date: '2026-09-28',
    dayName: 'Día 1',
    status: 'completed',
    entries: [],
    ...over,
  };
}

function makeRoutine(): Routine {
  return {
    id: 'r1',
    name: 'Push / Pull / Legs',
    archived: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    days: [
      {
        id: 'd1',
        name: 'Push',
        exercises: [
          {
            id: 'e1',
            name: 'Press banca',
            plannedSets: [
              { weight: 60, reps: 8 },
              { weight: 65, reps: 6 },
            ],
          },
        ],
      },
      { id: 'd2', name: 'Pull', exercises: [] },
      { id: 'd3', name: 'Legs', exercises: [] },
    ],
  };
}

const prefill = (planned: PlannedSet[], best?: (PerformedSet | undefined)[]) =>
  prefillFromHistory(planned, best?.map((set) => (set ? [set] : [])));

describe('deepClone', () => {
  it('no comparte referencias con el original', () => {
    const original = { days: [{ exercises: [{ sets: [1, 2] }] }] };
    const copy = deepClone(original);
    copy.days[0].exercises[0].sets.push(3);
    expect(original.days[0].exercises[0].sets).toEqual([1, 2]);
  });

  it('funciona sin structuredClone (navegadores antiguos)', () => {
    vi.stubGlobal('structuredClone', undefined);
    const original = { a: [1, 2], b: { c: 'x' } };
    const copy = deepClone(original);
    expect(copy).toEqual(original);
    copy.a.push(3);
    expect(original.a).toEqual([1, 2]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });
});

describe('normalizeName', () => {
  it('normaliza mayúsculas, acentos y espacios', () => {
    expect(normalizeName('  Press Banca ')).toBe('press banca');
    expect(normalizeName('Rodillo  de  bíceps')).toBe('rodillo de biceps');
  });
});

describe('findPreviousSession', () => {
  const anterior = makeSession({
    id: 'old',
    date: '2026-09-21',
    entries: [
      {
        exerciseName: 'Press Banca',
        sets: [{ weight: 62, reps: 8, done: true }, { weight: 67, reps: 5, done: true }],
      },
    ],
  });
  const masReciente = makeSession({
    id: 'newer',
    date: '2026-09-28',
    entries: [
      {
        exerciseName: 'press  banca',
        sets: [{ weight: 64, reps: 8, done: true }],
      },
    ],
  });

  it('encuentra la última sesión completada con el ejercicio (nombre normalizado)', () => {
    const found = findPreviousSession([masReciente, anterior], 'Press banca');
    expect(found?.id).toBe('newer');
  });

  it('excluye la sesión actual', () => {
    const found = findPreviousSession([masReciente, anterior], 'Press banca', {
      excludeId: 'newer',
    });
    expect(found?.id).toBe('old');
  });

  it('devuelve undefined si nadie entrenó ese ejercicio', () => {
    expect(findPreviousSession([masReciente, anterior], 'Sentadilla')).toBeUndefined();
  });

  it('ignora sesiones en curso', () => {
    const enCurso = makeSession({
      id: 'wip',
      status: 'in-progress',
      date: '2026-10-01',
      entries: [{ exerciseName: 'Press banca', sets: [] }],
    });
    const found = findPreviousSession([enCurso, masReciente], 'Press banca');
    expect(found?.id).toBe('newer');
  });

  it('findEntry encuentra el ejercicio dentro de una sesión', () => {
    const entry = findEntry(anterior, 'press BANCA');
    expect(entry?.sets).toHaveLength(2);
  });
});

describe('auditoría: solo cuentan las series marcadas como hechas', () => {
  const skipped = makeSession({
    id: 'skipped',
    date: '2026-10-15',
    entries: [
      {
        exerciseId: 'ex',
        exerciseName: 'Press banca',
        sets: [
          { weight: 200, reps: 1, done: false },
          { weight: 200, reps: 1, done: false },
        ],
      },
    ],
  });
  const real = makeSession({
    id: 'real',
    date: '2026-10-01',
    entries: [
      {
        exerciseId: 'ex',
        exerciseName: 'Press banca',
        sets: [
          { weight: 100, reps: 8, done: true },
          { weight: 100, reps: 7, done: true },
        ],
      },
    ],
  });
  const ref = { exerciseId: 'ex', name: 'Press banca' };

  it('el récord global ignora las series sin marcar', () => {
    expect(bestOverallForExercise([skipped, real], ref)).toMatchObject({
      weight: 100,
      reps: 8,
      done: true,
    });
  });

  it('el mejor por serie conserva el índice y descarta las no hechas', () => {
    const best = bestSetsForExercise([skipped, real], ref);
    expect(best.map((b) => b && [b.weight, b.reps])).toEqual([
      [100, 8],
      [100, 7],
    ]);
  });

  it('la sugerencia de una sesión nueva no usa series no hechas', () => {
    const best = bestSetsForExercise([skipped, real], ref);
    expect(prefill([{ weight: 60, reps: 8 }], best)[0]).toMatchObject({ weight: 100 });
  });

  it('la "sesión anterior" ignora una sesión donde no se hizo el ejercicio', () => {
    expect(findPreviousSession([skipped, real], ref)?.id).toBe('real');
  });

  it('sinceDate descarta resultados antiguos y recentSince mira 8 semanas atrás', () => {
    expect(recentSince('2026-10-29')).toBe('2026-09-03');
    expect(setHistoryForExercise([skipped, real], ref, { sinceDate: '2026-10-02' })).toEqual([[], []]);
    expect(setHistoryForExercise([skipped, real], ref, { sinceDate: '2026-10-01' })[0]).toHaveLength(1);
  });

  it('maxDate no deja comparar con sesiones posteriores', () => {
    expect(
      findPreviousSession([skipped, real], ref, { maxDate: '2026-10-02' })?.id,
    ).toBe('real');
    expect(
      bestSetsForExercise([skipped, real], ref, { maxDate: '2026-10-02' })[0]?.weight,
    ).toBe(100);
  });

  it('findEntry combina dos bloques del mismo ejercicio en la sesión', () => {
    const twice = makeSession({
      id: 'twice',
      entries: [
        { exerciseId: 'ex', exerciseName: 'Press banca', sets: [{ weight: 60, reps: 10, done: true }] },
        { exerciseId: 'ex', exerciseName: 'Press banca', sets: [{ weight: 120, reps: 3, done: true }] },
      ],
    });
    expect(findEntry(twice, ref)?.sets).toHaveLength(2);
    expect(bestOverallForExercise([twice], ref)?.weight).toBe(120);
  });
});

describe('prefillFromHistory — sugerencia de la sesión', () => {
  it('el mejor resultado solo sustituye al plan si lo alcanza en peso y reps', () => {
    const planned = [
      { weight: 60, reps: 8 },
      { weight: 65, reps: 6 },
    ];
    const best = [
      { weight: 62, reps: 8, done: true },
      { weight: 67, reps: 5, done: true },
    ];
    const result = prefill(planned, best);
    expect(result).toEqual([
      { weight: 62, reps: 8, done: false },
      { weight: 65, reps: 6, done: false },
    ]);
  });

  it('nunca combina el peso de un día con las reps de otro (35 × 8 y 50 × 3)', () => {
    const result = prefill([{ weight: 35, reps: 8 }], [{ weight: 50, reps: 3, done: true }]);
    expect(result[0]).toEqual({ weight: 35, reps: 8, done: false });
  });

  it('entre varios resultados elige el más exigente que alcanza el plan', () => {
    const result = prefillFromHistory(
      [{ weight: 35, reps: 8 }],
      [
        [
          { weight: 50, reps: 3, done: true },
          { weight: 37.5, reps: 8, done: true },
          { weight: 36, reps: 10, done: true },
        ],
      ],
    );
    expect(result[0]).toEqual({ weight: 37.5, reps: 8, done: false });
  });

  it('si el historial tiene menos series, el resto usa el plan', () => {
    const planned = [
      { weight: 60, reps: 8 },
      { weight: 65, reps: 6 },
    ];
    const best = [{ weight: 70, reps: 8, done: true }];
    const result = prefill(planned, best);
    expect(result[0].weight).toBe(70);
    expect(result[1].weight).toBe(65);
    expect(result[1].reps).toBe(6);
  });

  it('sin resultados previos usa el plan (y 0 si no hay peso planeado)', () => {
    const planned = [{ reps: 10 }, { weight: 50, reps: 8 }];
    const result = prefill(planned, undefined);
    expect(result[0]).toEqual({ weight: 0, reps: 10, done: false });
    expect(result[1]).toEqual({ weight: 50, reps: 8, done: false });
  });

  it('la duración toma la mayor de plan y mejor resultado (45 > 30)', () => {
    const planned = [
      { weight: 0, reps: 0, durationSec: 30 },
      { reps: 10 },
    ];
    const best = [
      { weight: 0, reps: 0, durationSec: 45, done: true },
      { weight: 40, reps: 12, done: true },
    ];
    const result = prefill(planned, best);
    expect(result[0]).toEqual({ weight: 0, reps: 0, done: false, durationSec: 45 });
    expect(result[1]).toEqual({ weight: 40, reps: 12, done: false });
    expect(result[1].durationSec).toBeUndefined();
  });

  it('sin resultados, la duración es la planeada (30 s)', () => {
    const result = prefill([{ weight: 0, reps: 0, durationSec: 30 }], undefined);
    expect(result[0]).toEqual({ weight: 0, reps: 0, done: false, durationSec: 30 });
  });

  it('un rango en el plan llega a la sesión como número fijo con las reps conseguidas', () => {
    const planned = [
      { weight: 0, reps: 4, repsMax: 6 },
      { reps: 10 },
    ];
    const best = [
      { weight: 0, reps: 5, done: true },
      { weight: 40, reps: 12, done: true },
    ];
    const result = prefill(planned, best);
    expect(result[0]).toEqual({ weight: 0, reps: 5, done: false });
    expect(result[0].repsMax).toBeUndefined();
    expect(result[1].reps).toBe(12);
    expect(result[1].repsMax).toBeUndefined();
  });

  it('sin resultados, la sesión sugiere el mínimo del rango del plan (4)', () => {
    const result = prefill([{ weight: 0, reps: 4, repsMax: 6 }], undefined);
    expect(result[0]).toEqual({ weight: 0, reps: 4, done: false });
    expect(result[0].repsMax).toBeUndefined();
  });

  it('un rango antiguo en la historia no introduce un rango en la sesión', () => {
    const result = prefill(
      [{ weight: 0, reps: 4, repsMax: 6 }],
      [{ weight: 0, reps: 5, repsMax: 7, done: true }],
    );
    expect(result[0]).toEqual({ weight: 0, reps: 5, done: false });
    expect(result[0].repsMax).toBeUndefined();
  });

  it('un mejor por encima del rango no lo convierte en reps fijas: sugiere el mínimo', () => {
    const result = prefill(
      [{ reps: 4, repsMax: 6 }],
      [{ weight: 0, reps: 10, done: true }],
    );
    expect(result[0].reps).toBe(4);
    expect(result[0].repsMax).toBeUndefined();
  });

  it('al subir de peso se sugiere el mínimo del rango (4 a 120 kg)', () => {
    const planned = [{ weight: 120, reps: 4, repsMax: 6 }];
    const best = [{ weight: 115, reps: 6, done: true }];
    const result = prefill(planned, best);
    expect(result[0]).toEqual({ weight: 120, reps: 4, done: false });
  });

  it('con el mismo peso se mantienen las reps de la mejor, sin bajar al mínimo', () => {
    const planned = [{ weight: 115, reps: 4, repsMax: 6 }];
    const best = [{ weight: 115, reps: 5, done: true }];
    const result = prefill(planned, best);
    expect(result[0]).toEqual({ weight: 115, reps: 5, done: false });
    expect(result[0].repsMax).toBeUndefined();
  });

  it('el peso superior de la historia sube la sugerencia con sus reps (sin rango en la sesión)', () => {
    const planned = [{ weight: 115, reps: 4, repsMax: 6 }];
    const best = [{ weight: 120, reps: 6, done: true }];
    const result = prefill(planned, best);
    expect(result[0]).toEqual({ weight: 120, reps: 6, done: false });
    expect(result[0].repsMax).toBeUndefined();
  });

  it('reps por encima del rango (8 > 6) mantienen el mínimo del rango', () => {
    const planned = [{ weight: 115, reps: 4, repsMax: 6 }];
    const best = [{ weight: 115, reps: 8, done: true }];
    const result = prefill(planned, best);
    expect(result[0]).toEqual({ weight: 115, reps: 4, done: false });
  });
});

describe('bestSetsForExercise / bestOverallForExercise', () => {
  const mejor = makeSession({
    id: 'buena',
    date: '2026-09-21',
    entries: [
      {
        exerciseName: 'Press banca',
        sets: [
          { weight: 120, reps: 6, done: true },
          { weight: 120, reps: 6, done: true },
        ],
      },
    ],
  });
  const mala = makeSession({
    id: 'mala',
    date: '2026-09-28',
    entries: [
      {
        exerciseName: 'Press banca',
        sets: [
          { weight: 110, reps: 4, done: true },
          { weight: 110, reps: 5, done: true },
        ],
      },
    ],
  });

  it('de cada serie guarda el mejor resultado, no el de la última sesión', () => {
    const best = bestSetsForExercise([mala, mejor], { name: 'Press banca' });
    expect(best.map((b) => b && [b.weight, b.reps])).toEqual([
      [120, 6],
      [120, 6],
    ]);
  });

  it('ignora las sesiones en curso', () => {
    const enCurso = makeSession({
      id: 'wip',
      status: 'in-progress',
      date: '2026-10-01',
      entries: [{ exerciseName: 'Press banca', sets: [{ weight: 200, reps: 20, done: true }] }],
    });
    const best = bestSetsForExercise([enCurso, mejor], { name: 'Press banca' });
    expect(best[0]?.weight).toBe(120);
  });

  it('los índices sin serie devuelven undefined', () => {
    const best = bestSetsForExercise([mejor], { name: 'Press banca' });
    expect(best).toHaveLength(2);
    expect(best[2]).toBeUndefined();
  });

  it('el mejor global es el más exigente (6 × 120 kg de 6-6-5-5)', () => {
    const sesion = makeSession({
      entries: [
        {
          exerciseName: 'Press banca',
          sets: [
            { weight: 120, reps: 6, done: true },
            { weight: 120, reps: 6, done: true },
            { weight: 120, reps: 5, done: true },
            { weight: 120, reps: 5, done: true },
          ],
        },
      ],
    });
    const best = bestOverallForExercise([sesion], { name: 'Press banca' });
    expect([best?.weight, best?.reps]).toEqual([120, 6]);
  });

  it('en cronometradas manda la mayor duración', () => {
    const larga = makeSession({
      entries: [
        { exerciseName: 'Plancha', sets: [{ weight: 0, reps: 0, durationSec: 45, done: true }] },
      ],
    });
    const corta = makeSession({
      id: 'otra',
      date: '2026-09-21',
      entries: [
        { exerciseName: 'Plancha', sets: [{ weight: 0, reps: 0, durationSec: 30, done: true }] },
      ],
    });
    expect(bestOverallForExercise([corta, larga], { name: 'Plancha' })?.durationSec).toBe(45);
  });
});

describe('mergeWithBest — tabla de reglas (plan | mejor → sugerencia)', () => {
  const rango = { weight: 115, reps: 4, repsMax: 6 };
  const fijo = { weight: 35, reps: 8 };

  it('plan 4-6 a 115 con mejor 5 a 115 → 5-6 a 115 (mantiene las reps conseguidas)', () => {
    expect(mergeWithBest(rango, { weight: 115, reps: 5, done: true })).toEqual({
      weight: 115,
      reps: 5,
      repsMax: 6,
    });
  });

  it('plan 4-6 a 115 con mejor 3 a 115 → 4-6 a 115 (se mantiene el plan)', () => {
    expect(mergeWithBest(rango, { weight: 115, reps: 3, done: true })).toEqual({
      weight: 115,
      reps: 4,
      repsMax: 6,
    });
  });

  it('plan 4-6 a 115 con mejor 4 a 120 → 4-6 a 120 (sube el peso)', () => {
    expect(mergeWithBest(rango, { weight: 120, reps: 4, done: true })).toEqual({
      weight: 120,
      reps: 4,
      repsMax: 6,
    });
  });

  it('plan 4-6 a 115 con mejor 5 a 120 → 5-6 a 120 (sube el peso, no las reps)', () => {
    expect(mergeWithBest(rango, { weight: 120, reps: 5, done: true })).toEqual({
      weight: 120,
      reps: 5,
      repsMax: 6,
    });
  });

  it('plan 4-6 a 115 con mejor 6 a 115 → 6 a 115 (el tope del rango, nunca menos reps)', () => {
    expect(mergeWithBest(rango, { weight: 115, reps: 6, done: true })).toEqual({
      weight: 115,
      reps: 6,
      repsMax: 6,
    });
  });

  it('plan 8 a 35 con mejor 9 a 35 → 9 a 35 (nuevas reps)', () => {
    expect(mergeWithBest(fijo, { weight: 35, reps: 9, done: true })).toEqual({
      weight: 35,
      reps: 9,
    });
  });

  it('plan 8 a 35 con mejor 8 a 40 → 8 a 40 (nuevo peso)', () => {
    expect(mergeWithBest(fijo, { weight: 40, reps: 8, done: true })).toEqual({
      weight: 40,
      reps: 8,
    });
  });

  it('plan 8 a 35 con mejor 7 a 35 → 8 a 35 (se mantienen las reps planeadas)', () => {
    expect(mergeWithBest(fijo, { weight: 35, reps: 7, done: true })).toEqual({
      weight: 35,
      reps: 8,
    });
  });

  it('plan 8 a 35 con mejor 8 a 30 → 8 a 35 (se mantiene el peso planeado)', () => {
    expect(mergeWithBest(fijo, { weight: 30, reps: 8, done: true })).toEqual({
      weight: 35,
      reps: 8,
    });
  });

  it('plan 30 s con mejor 45 s → 45 s (manda la mayor duración)', () => {
    expect(
      mergeWithBest(
        { reps: 0, durationSec: 30 },
        { weight: 0, reps: 0, durationSec: 45, done: true },
      ),
    ).toEqual({ reps: 0, durationSec: 45 });
  });

  it('plan 30 s con mejor 25 s → 30 s (se mantiene la duración planeada)', () => {
    expect(
      mergeWithBest(
        { reps: 0, durationSec: 30 },
        { weight: 0, reps: 0, durationSec: 25, done: true },
      ),
    ).toEqual({ reps: 0, durationSec: 30 });
  });

  it('sin resultados el plan no cambia (nunca se actualiza solo)', () => {
    expect(mergeWithBest({ weight: 115, reps: 4, repsMax: 6, note: 'x' }, undefined)).toEqual({
      weight: 115,
      reps: 4,
      repsMax: 6,
      note: 'x',
    });
  });

  it('plan 4-6 a 115 con mejor 3 a 120 → 4-6 a 115 (no llega al mínimo del rango)', () => {
    expect(mergeWithBest(rango, { weight: 120, reps: 3, done: true })).toEqual({
      weight: 115,
      reps: 4,
      repsMax: 6,
    });
  });

  it('plan 8 a 35 con mejor 3 a 50 → 8 a 35 (no se mezclan peso y reps)', () => {
    expect(mergeWithBest(fijo, { weight: 50, reps: 3, done: true })).toEqual({
      weight: 35,
      reps: 8,
    });
  });

  it('suggestFromHistory sin resultados que alcancen el plan lo deja igual', () => {
    expect(suggestFromHistory(fijo, [{ weight: 50, reps: 3, done: true }])).toEqual(fijo);
  });

  it('mejor por encima del rango → el rango se conserva (sube la progresión, no las reps)', () => {
    expect(
      mergeWithBest(rango, { weight: 115, reps: 8, done: true }),
    ).toEqual({ weight: 115, reps: 4, repsMax: 6 });
  });
});

describe('buildSessionFromDay', () => {
  it('crea una sesión sugerida con lo mejor del historial', () => {
    const routine = makeRoutine();
    const previous = makeSession({
      id: 'prev',
      date: '2026-09-28',
      entries: [
        {
          exerciseName: 'Press banca',
          sets: [
            { weight: 62, reps: 8, done: true },
            { weight: 67, reps: 5, done: true },
          ],
        },
      ],
    });

    const session = buildSessionFromDay(routine, routine.days[0], [previous], [], '2026-10-01');

    expect(session.status).toBe('in-progress');
    expect(session.date).toBe('2026-10-01');
    expect(session.routineId).toBe('r1');
    expect(session.entries).toHaveLength(1);
    expect(session.entries[0].sets).toEqual([
      { weight: 62, reps: 8, done: false },
      { weight: 65, reps: 6, done: false },
    ]);
  });

  it('arranca con lo de la semana anterior aunque un resultado más antiguo sea mayor', () => {
    const routine = makeRoutine();
    routine.days[0].exercises[0].plannedSets = [{ weight: 12.5, reps: 4, repsMax: 6 }];
    const older = makeSession({
      id: 'older',
      date: '2026-09-10',
      entries: [{ exerciseName: 'Press banca', sets: [{ weight: 15, reps: 6, done: true }] }],
    });
    const previous = makeSession({
      id: 'prev',
      date: '2026-09-28',
      entries: [{ exerciseName: 'Press banca', sets: [{ weight: 12.5, reps: 4, done: true }] }],
    });

    const session = buildSessionFromDay(
      routine,
      routine.days[0],
      [previous, older],
      [],
      '2026-10-01',
    );

    expect(session.entries[0].sets).toEqual([{ weight: 12.5, reps: 4, done: false }]);
  });

  it('ignora los resultados de hace más de 8 semanas', () => {
    const routine = makeRoutine();
    const old = makeSession({
      id: 'old',
      date: '2026-07-01',
      entries: [{ exerciseName: 'Press banca', sets: [{ weight: 80, reps: 8, done: true }] }],
    });

    const session = buildSessionFromDay(routine, routine.days[0], [old], [], '2026-10-01');

    expect(session.entries[0].sets[0]).toEqual({ weight: 60, reps: 8, done: false });
  });

  it('las series cronometradas del plan llegan a la sesión', () => {
    const routine = makeRoutine();
    routine.days[0].exercises[0].plannedSets = [
      { weight: 0, reps: 0, durationSec: 30 },
      { reps: 8 },
    ];

    const session = buildSessionFromDay(routine, routine.days[0], []);

    expect(session.entries[0].sets).toEqual([
      { weight: 0, reps: 0, done: false, durationSec: 30 },
      { weight: 0, reps: 8, done: false },
    ]);
  });

  it('un rango en el plan (4-6) llega a la sesión como 4 fijo', () => {
    const routine = makeRoutine();
    routine.days[0].exercises[0].plannedSets = [
      { weight: 60, reps: 4, repsMax: 6 },
      { weight: 65, reps: 8 },
    ];

    const session = buildSessionFromDay(routine, routine.days[0], []);

    expect(session.entries[0].sets).toEqual([
      { weight: 60, reps: 4, done: false },
      { weight: 65, reps: 8, done: false },
    ]);
  });

  it('la subida manual del plan manda y la sesión toma su mínimo', () => {
    const routine = makeRoutine();
    routine.days[0].exercises[0].plannedSets = [
      { weight: 130, reps: 4, repsMax: 6 },
      { weight: 130, reps: 4, repsMax: 6 },
    ];
    const previous = makeSession({
      id: 'prev',
      date: '2026-09-28',
      entries: [
        {
          exerciseName: 'Press banca',
          sets: [
            { weight: 120, reps: 6, done: true },
            { weight: 120, reps: 6, done: true },
          ],
        },
      ],
    });

    const session = buildSessionFromDay(routine, routine.days[0], [previous], [], '2026-10-01');

    expect(session.entries[0].sets).toEqual([
      { weight: 130, reps: 4, done: false },
      { weight: 130, reps: 4, done: false },
    ]);
  });
});

describe('cloneRoutine', () => {
  it('clona en profundidad con ids nuevos y marca el origen', () => {
    const original = makeRoutine();
    const copy = cloneRoutine(original);

    expect(copy.id).not.toBe(original.id);
    expect(copy.name).toBe(`Copia de ${original.name}`);
    expect(copy.sourceRoutineId).toBe(original.id);
    expect(copy.days).toHaveLength(original.days.length);
    expect(copy.days[0].id).not.toBe(original.days[0].id);
    expect(copy.days[0].exercises[0].id).not.toBe(original.days[0].exercises[0].id);
    expect(copy.days[0].exercises[0].plannedSets).toEqual(
      original.days[0].exercises[0].plannedSets,
    );

    copy.days[0].exercises[0].plannedSets[0].weight = 999;
    expect(original.days[0].exercises[0].plannedSets[0].weight).toBe(60);
  });
});

describe('suggestDay', () => {
  it('empieza por el primer día si no hay sesiones', () => {
    const routine = makeRoutine();
    expect(suggestDay(routine, [])?.id).toBe('d1');
  });

  it('sigue el orden y pasa de la vuelta', () => {
    const routine = makeRoutine();
    const hechas = [
      makeSession({ id: 'a', date: '2026-09-24', routineId: 'r1', dayId: 'd1' }),
      makeSession({ id: 'b', date: '2026-09-26', routineId: 'r1', dayId: 'd2' }),
    ];
    expect(suggestDay(routine, hechas)?.id).toBe('d3');
    const tres = [
      ...hechas,
      makeSession({ id: 'c', date: '2026-09-29', routineId: 'r1', dayId: 'd3' }),
    ];
    expect(suggestDay(routine, tres)?.id).toBe('d1');
  });
});

describe('parseWeight', () => {
  it('lee pesos con coma o punto, y el cero', () => {
    expect(parseWeight('62,5')).toBe(62.5);
    expect(parseWeight(' 1.25 ')).toBe(1.25);
    expect(parseWeight('0')).toBe(0);
  });

  it('rechaza negativos, vacío y texto', () => {
    expect(parseWeight('-20')).toBeNull();
    expect(parseWeight('-')).toBeNull();
    expect(parseWeight('')).toBeNull();
    expect(parseWeight('abc')).toBeNull();
  });
});

describe('parseRepsFixed (campo de reps de la sesión)', () => {
  it('acepta solo un número y redondea', () => {
    expect(parseRepsFixed('10')).toBe(10);
    expect(parseRepsFixed(' 8,5 ')).toBe(9);
  });

  it('rechaza rangos y texto no numérico', () => {
    expect(parseRepsFixed('4-6')).toBeNull();
    expect(parseRepsFixed('4 – 6')).toBeNull();
    expect(parseRepsFixed('-3')).toBeNull();
    expect(parseRepsFixed('')).toBeNull();
    expect(parseRepsFixed('abc')).toBeNull();
  });
});

describe('parseRepsRange / fmtReps', () => {
  it('acepta un número fijo y redondea', () => {
    expect(parseRepsRange('10')).toEqual({ reps: 10 });
    expect(parseRepsRange(' 8,5 ')).toEqual({ reps: 9 });
    expect(parseRepsRange('-3')).toBeNull();
  });

  it('acepta un rango y lo normaliza de menor a mayor', () => {
    expect(parseRepsRange('4-6')).toEqual({ reps: 4, repsMax: 6 });
    expect(parseRepsRange('4 – 6')).toEqual({ reps: 4, repsMax: 6 });
    expect(parseRepsRange('6-4')).toEqual({ reps: 4, repsMax: 6 });
    expect(parseRepsRange('5-5')).toEqual({ reps: 5 });
  });

  it('rechaza lo que no sea número ni rango', () => {
    expect(parseRepsRange('')).toBeNull();
    expect(parseRepsRange('abc')).toBeNull();
    expect(parseRepsRange('4-6-8')).toBeNull();
    expect(parseRepsRange('-')).toBeNull();
  });

  it('fmtReps pinta 10 o 4-6', () => {
    expect(fmtReps(10)).toBe('10');
    expect(fmtReps(4, 6)).toBe('4-6');
    expect(fmtReps(6, 6)).toBe('6');
  });
});

describe('fmtRelative', () => {
  it('distingue hoy, ayer y el pasado reciente', () => {
    expect(fmtRelative('2026-10-21', '2026-10-21')).toBe('hoy');
    expect(fmtRelative('2026-10-20', '2026-10-21')).toBe('ayer');
    expect(fmtRelative('2026-10-18', '2026-10-21')).toBe('hace 3 días');
  });

  it('las fechas futuras no se muestran como "hoy"', () => {
    expect(fmtRelative('2026-10-22', '2026-10-21')).toBe('mañana');
    expect(fmtRelative('2026-10-25', '2026-10-21')).toBe('en 4 días');
  });
});

describe('formato de pesos (es-ES)', () => {
  it('usa coma decimal para mostrar', () => {
    expect(fmtWeight(60)).toBe('60');
    expect(fmtWeight(60.5)).toBe('60,5');
    expect(fmtWeight(12345.5)).toBe('12.345,5');
  });

  it('conserva dos decimales (discos de 1,25 kg)', () => {
    expect(fmtWeight(1.25)).toBe('1,25');
    expect(fmtWeightInput(90.25)).toBe('90,25');
  });

  it('en inputs no agrupa miles (para poder releerlos)', () => {
    expect(fmtWeightInput(60.5)).toBe('60,5');
    expect(fmtWeightInput(1234.5)).toBe('1234,5');
  });
});

describe('plural — concordancia de cantidades', () => {
  it('usa singular solo con 1', () => {
    expect(plural(1, 'serie', 'series')).toBe('1 serie');
    expect(plural(2, 'serie', 'series')).toBe('2 series');
    expect(plural(0, 'sesión', 'sesiones')).toBe('0 sesiones');
  });
});

describe('routineSpan — primera y última vez de una rutina', () => {
  const sessions = [
    makeSession({ id: 'a', date: '2026-09-02', routineId: 'r1' }),
    makeSession({ id: 'b', date: '2026-10-23', routineId: 'r1' }),
    makeSession({ id: 'c', date: '2026-09-20', routineId: 'r1' }),
    makeSession({ id: 'd', date: '2026-11-05', routineId: 'r1', status: 'in-progress' }),
    makeSession({ id: 'e', date: '2026-08-01', routineId: 'otra' }),
  ];

  it('usa solo las sesiones completadas de esa rutina', () => {
    expect(routineSpan('r1', sessions)).toMatchObject({ first: '2026-09-02', last: '2026-10-23' });
  });

  it('las semanas son la resta de la semana del último día menos la del primero', () => {
    // Miércoles 2 sep (semana del 31 ago) → viernes 23 oct (semana del 19 oct): 7 semanas.
    expect(routineSpan('r1', sessions)?.weeks).toBe(7);
    expect(
      routineSpan('r2', [
        makeSession({ id: 'x', date: '2026-10-25', routineId: 'r2' }),
        makeSession({ id: 'y', date: '2026-10-26', routineId: 'r2' }),
      ])?.weeks,
    ).toBe(1);
  });

  it('una sola sesión: 0 semanas; sin sesiones: nada', () => {
    expect(routineSpan('r3', [makeSession({ date: '2026-10-29', routineId: 'r3' })])).toEqual({
      first: '2026-10-29',
      last: '2026-10-29',
      weeks: 0,
    });
    expect(routineSpan('vacia', sessions)).toBeUndefined();
  });
});

describe('stats', () => {
  it('volumen = Σ peso × reps de series hechas', () => {
    const session = makeSession({
      entries: [
        {
          exerciseName: 'Press',
          sets: [
            { weight: 60, reps: 8, done: true },
            { weight: 65, reps: 6, done: false },
          ],
        },
      ],
    });
    expect(volumeOf(session)).toBe(480);
  });

  it('las series cronometradas no suman volumen', () => {
    const session = makeSession({
      entries: [
        {
          exerciseName: 'Plancha',
          sets: [
            { weight: 60, reps: 8, done: true },
            { weight: 10, reps: 8, done: true, durationSec: 30 },
            { weight: 65, reps: 6, done: false },
          ],
        },
      ],
    });
    expect(volumeOf(session)).toBe(480);
  });

  it('un rango antiguo en datos de sesión cuenta el extremo alto en el volumen', () => {
    const session = makeSession({
      entries: [
        {
          exerciseName: 'Press',
          sets: [
            { weight: 100, reps: 4, repsMax: 6, done: true },
            { weight: 100, reps: 4, repsMax: 6, done: false },
          ],
        },
      ],
    });
    expect(volumeOf(session)).toBe(600);
  });

  it('"últimos 30 días" son exactamente 30 fechas (incluye hoy)', () => {
    const offset = (n: number) => {
      const d = new Date();
      d.setDate(d.getDate() - n);
      return todayISO(d);
    };
    const sessions = [
      makeSession({ id: 'hoy', date: offset(0) }),
      makeSession({ id: 'hace29', date: offset(29) }),
      makeSession({ id: 'hace30', date: offset(30) }),
    ];
    expect(sessionsInLast(sessions, 30).map((s) => s.id)).toEqual(['hoy', 'hace29']);
  });

  it('racha de días consecutivos', () => {
    const hoy = new Date();
    const iso = (offset: number) => {
      const d = new Date(hoy);
      d.setDate(d.getDate() - offset);
      return todayISO(d); // fecha LOCAL: toISOString() es UTC y hacía el test inestable
    };
    const sesiones = [
      makeSession({ id: '1', date: iso(0) }),
      makeSession({ id: '2', date: iso(1) }),
      makeSession({ id: '3', date: iso(2) }),
      makeSession({ id: '4', date: iso(5) }),
    ];
    expect(streak(sesiones)).toBe(3);
    expect(streak([])).toBe(0);
    expect(streak([makeSession({ id: 'x', date: iso(4) })])).toBe(0);
  });
});

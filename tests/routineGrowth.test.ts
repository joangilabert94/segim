import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/db/idb', () => ({
  saveRoutines: vi.fn(async () => undefined),
  saveExercises: vi.fn(async () => undefined),
  saveSettings: vi.fn(async () => undefined),
  saveSession: vi.fn(async () => undefined),
  replaceAllData: vi.fn(async () => undefined),
}));
vi.mock('../src/theme', () => ({ applyTheme: vi.fn() }));
vi.mock('../src/services/notices', () => ({ pushNotice: vi.fn() }));

import type { Exercise, PerformedSet, PlannedSet, Routine, Session } from '../src/models';
import { DEFAULT_SETTINGS } from '../src/models';
import { saveRoutines } from '../src/db/idb';
import { todayISO } from '../src/services/format';
import { profileLookup } from '../src/services/load';
import { pushNotice } from '../src/services/notices';
import {
  applyGrowth,
  growthText,
  revertGrowth,
  routineGrowth,
} from '../src/services/routineGrowth';
import {
  finalizeSession,
  getRoutine,
  patchRoutine,
  patchSession,
  replaceAll,
  setSessionDeload,
  startFreeSession,
  startSessionFromDay,
  undoRoutineGrowth,
} from '../src/state';

const TODAY = '2026-12-22';
const done = (weight: number, reps: number): PerformedSet => ({ weight, reps, done: true });

const exercise = (id: string, name: string, extra: Partial<Exercise> = {}): Exercise => ({
  id,
  name,
  createdAt: '2026-01-01T00:00:00.000Z',
  ...extra,
});

const routine = (plannedSets: PlannedSet[], id = 'r1'): Routine => ({
  id,
  name: 'Fuerza',
  archived: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  days: [
    {
      id: `${id}-d1`,
      name: 'Push',
      exercises: [{ id: `${id}-e1`, exerciseId: 'press', name: 'Press banca', plannedSets }],
    },
  ],
});

const session = (
  sets: PerformedSet[],
  date = TODAY,
  extra: Partial<Session> = {},
): Session => ({
  id: `s-${date}-${sets.length}-${sets[0]?.weight}`,
  date,
  dayName: 'Push',
  status: 'completed',
  entries: [{ exerciseId: 'press', exerciseName: 'Press banca', sets }],
  ...extra,
});

const lookup = (press: Partial<Exercise> = {}) =>
  profileLookup([exercise('press', 'Press banca', press)], DEFAULT_SETTINGS);

const grow = (
  plannedSets: PlannedSet[],
  sessions: Session[],
  press: Partial<Exercise> = {},
): PlannedSet[] => {
  const draft = routine(plannedSets);
  const growth = routineGrowth(draft, sessions, lookup(press), TODAY);
  if (growth) applyGrowth(draft, growth);
  return draft.days[0].exercises[0].plannedSets;
};

describe('la rutina sube a las mejores marcas', () => {
  it('sube el peso serie a serie y conserva reps, rango y nota', () => {
    expect(
      grow(
        [
          { weight: 60, reps: 8, repsMax: 12, note: 'lento' },
          { weight: 50, reps: 10 },
        ],
        [session([done(65, 11), done(52.5, 12)])],
      ),
    ).toEqual([
      { weight: 65, reps: 8, repsMax: 12, note: 'lento' },
      { weight: 52.5, reps: 10 },
    ]);
  });

  it('más reps con el mismo peso no cambian el plan', () => {
    expect(
      routineGrowth(routine([{ weight: 60, reps: 8, repsMax: 12 }]), [session([done(60, 12)])], lookup(), TODAY),
    ).toBeUndefined();
  });

  it('nunca baja, ni sube con menos reps de las del plan', () => {
    const plan = [{ weight: 60, reps: 8 }];
    expect(grow(plan, [session([done(55, 12)])])).toEqual(plan);
    expect(grow(plan, [session([done(80, 5)])])).toEqual(plan);
  });

  it('no cuentan las series sin marcar, las sesiones en curso ni lo de hace más de 8 semanas', () => {
    const plan = [{ weight: 60, reps: 8 }];
    expect(
      grow(plan, [
        session([{ weight: 70, reps: 8, done: false }]),
        session([done(75, 8)], TODAY, { status: 'in-progress' }),
        session([done(80, 8)], '2026-09-01'),
      ]),
    ).toEqual(plan);
  });

  it('elige la mejor marca de varias sesiones, no la última', () => {
    expect(
      grow([{ weight: 60, reps: 8 }], [
        session([done(62.5, 8)], '2026-12-20'),
        session([done(67.5, 8)], '2026-12-01'),
      ])[0].weight,
    ).toBe(67.5);
  });

  it('en asistidos, progresar es quitar asistencia', () => {
    const press = { load: 'assisted' as const };
    expect(grow([{ weight: 30, reps: 8 }], [session([done(20, 8)])], press)[0].weight).toBe(20);
    expect(grow([{ weight: 30, reps: 8 }], [session([done(40, 8)])], press)[0].weight).toBe(30);
  });

  it('en cronometradas manda el peso, si se aguanta el tiempo del plan', () => {
    const timed = (weight: number, durationSec: number) => ({ ...done(weight, 1), durationSec });
    const plan = [{ weight: 10, reps: 1, durationSec: 30 }];
    expect(
      grow(plan, [
        session([timed(10, 60)], '2026-12-20'),
        session([timed(15, 30)], '2026-12-18'),
        session([timed(20, 10)], '2026-12-16'),
      ]),
    ).toEqual([{ weight: 15, reps: 1, durationSec: 30 }]);
  });

  it('rellena el peso que faltaba, pero sin carga sigue sin carga', () => {
    expect(grow([{ reps: 8 }], [session([done(40, 8)])])).toEqual([{ weight: 40, reps: 8 }]);
    expect(grow([{ reps: 8 }], [session([done(0, 8)])])).toEqual([{ reps: 8 }]);
  });

  it('deshacer respeta lo que se haya editado después', () => {
    const draft = routine([{ weight: 60, reps: 8 }, { reps: 8 }, { weight: 50, reps: 8 }]);
    const growth = routineGrowth(
      draft,
      [session([done(65, 8), done(40, 8), done(55, 8)])],
      lookup(),
      TODAY,
    );
    applyGrowth(draft, growth!);
    draft.days[0].exercises[0].plannedSets[2].weight = 70;
    revertGrowth(draft, growth!);
    expect(draft.days[0].exercises[0].plannedSets).toEqual([
      { weight: 60, reps: 8 },
      { reps: 8 },
      { weight: 70, reps: 8 },
    ]);
  });

  it('el aviso nombra cada ejercicio una vez y resume a partir de tres', () => {
    const change = (n: number, to: number, set = 0) => ({
      dayId: 'd',
      routineExerciseId: `e${n}`,
      exerciseId: `x${n}`,
      exerciseName: `Ej ${n}`,
      set,
      to,
    });
    const growth = {
      routineId: 'r1',
      routineName: 'Fuerza',
      changes: [change(1, 60), change(1, 62.5, 1), change(2, 20), change(3, 30), change(4, 40)],
    };
    expect(growthText(growth, lookup(), 'kg')).toBe(
      '⬆️ «Fuerza» sube de peso: Ej 1 (62,5 kg), Ej 2 (20 kg), Ej 3 (30 kg) y 1 ejercicio más.',
    );
  });
});

describe('al terminar una sesión', () => {
  const weightOf = (id: string) => getRoutine(id)?.days[0].exercises[0].plannedSets[0].weight;
  const inProgress = (weight: number, extra: Partial<Session> = {}) =>
    session([done(weight, 8)], todayISO(), { id: 'now', status: 'in-progress', ...extra });

  const load = (sessions: Session[]) =>
    replaceAll({
      routines: [routine([{ weight: 60, reps: 8 }]), routine([{ weight: 60, reps: 8 }], 'r2')],
      exercises: [exercise('press', 'Press banca')],
      sessions,
      settings: { ...DEFAULT_SETTINGS, activeRoutineId: 'r1' },
    });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sube y guarda solo la rutina entrenada, y se puede deshacer', async () => {
    await load([inProgress(65, { routineId: 'r2', dayId: 'r2-d1' })]);
    const result = finalizeSession('now');

    expect(weightOf('r2')).toBe(65);
    expect(weightOf('r1')).toBe(60);
    expect(saveRoutines).toHaveBeenCalled();

    undoRoutineGrowth(result!.growth!);
    expect(weightOf('r2')).toBe(60);
  });

  it('una sesión libre hace subir la rutina activa', async () => {
    await load([inProgress(65)]);
    finalizeSession('now');
    expect(weightOf('r1')).toBe(65);
    expect(weightOf('r2')).toBe(60);
  });

  it('una descarga no sube la rutina, aunque haya marcas mejores en el historial', async () => {
    await load([inProgress(40, { routineId: 'r1' }), session([done(65, 8)], todayISO(), { id: 'old' })]);
    setSessionDeload('now', true);
    expect(finalizeSession('now')?.growth).toBeUndefined();
    expect(weightOf('r1')).toBe(60);
  });

  it('sin mejora no toca la rutina', async () => {
    await load([inProgress(60, { routineId: 'r1' })]);
    const before = getRoutine('r1');
    expect(finalizeSession('now')?.growth).toBeUndefined();
    expect(getRoutine('r1')).toBe(before);
    expect(saveRoutines).not.toHaveBeenCalled();
  });

  it('empezar otra sesión cierra la anterior, sube la rutina y avisa', async () => {
    await load([inProgress(65, { routineId: 'r1' })]);
    startFreeSession();
    expect(weightOf('r1')).toBe(65);
    expect(pushNotice).toHaveBeenCalledWith(
      expect.stringContaining('Press banca (65 kg)'),
      'ok',
      expect.objectContaining({ action: expect.objectContaining({ label: 'Deshacer' }) }),
    );
  });

  it('la sesión siguiente parte del plan ya subido', async () => {
    await load([inProgress(65, { routineId: 'r1' })]);
    const stale = getRoutine('r1')!;
    const next = startSessionFromDay(stale, stale.days[0]);
    expect(next.entries[0].sets[0]).toMatchObject({ weight: 65, reps: 8, done: false });
  });

  it('la progresión doble sigue funcionando sobre el rango intacto', async () => {
    await load([]);
    patchRoutine('r1', (r) => {
      r.days[0].exercises[0].plannedSets[0].repsMax = 12;
    });
    const r1 = getRoutine('r1')!;
    const current = startSessionFromDay(r1, r1.days[0]);
    patchSession(current.id, (s) => {
      s.entries[0].sets[0] = done(62.5, 12);
    });
    finalizeSession(current.id);
    expect(getRoutine('r1')?.days[0].exercises[0].plannedSets[0]).toEqual({
      weight: 62.5,
      reps: 8,
      repsMax: 12,
    });
  });
});

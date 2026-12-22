import type { Routine, Session, Unit } from '../models';
import { reachesPlan, recentSince, setHistoryForExercise } from './bestResults';
import { plural, todayISO } from './format';
import { compareLoad, fmtLoadUnit, type ProfileLookup } from './load';

export interface WeightChange {
  dayId: string;
  routineExerciseId: string;
  exerciseId?: string;
  exerciseName: string;
  set: number;
  from?: number;
  to: number;
}

export interface RoutineGrowth {
  routineId: string;
  routineName: string;
  changes: WeightChange[];
}

/**
 * Pesos del plan que se quedan por detrás de la mejor marca reciente de esa serie.
 * Solo el peso: subir también las reps en cada sesión iría estrechando el rango (8-12 →
 * 11-12) hasta dejar sin sitio a la progresión doble. Nunca baja un peso.
 */
export function routineGrowth(
  routine: Routine,
  sessions: Session[],
  profileOf: ProfileLookup,
  date: string = todayISO(),
): RoutineGrowth | undefined {
  const changes: WeightChange[] = [];
  for (const day of routine.days) {
    for (const ex of day.exercises) {
      const profile = profileOf(ex.exerciseId);
      const history = setHistoryForExercise(
        sessions,
        { exerciseId: ex.exerciseId, name: ex.name },
        { maxDate: date, sinceDate: recentSince(date) },
      );
      ex.plannedSets.forEach((planned, set) => {
        const weights = (history[set] ?? [])
          .filter((done) => reachesPlan(done, planned, profile))
          .map((done) => done.weight);
        if (weights.length === 0) return;
        const to = weights.reduce((a, b) => (compareLoad(b, a, profile) > 0 ? b : a));
        // Sin peso en el plan y 0 en el resultado: sigue siendo "sin carga".
        if (to === (planned.weight ?? 0)) return;
        changes.push({
          dayId: day.id,
          routineExerciseId: ex.id,
          exerciseId: ex.exerciseId,
          exerciseName: ex.name,
          set,
          ...(planned.weight !== undefined ? { from: planned.weight } : {}),
          to,
        });
      });
    }
  }
  return changes.length > 0
    ? { routineId: routine.id, routineName: routine.name, changes }
    : undefined;
}

const plannedSetOf = (routine: Routine, change: WeightChange) =>
  routine.days
    .find((d) => d.id === change.dayId)
    ?.exercises.find((e) => e.id === change.routineExerciseId)?.plannedSets[change.set];

export function applyGrowth(draft: Routine, growth: RoutineGrowth): void {
  for (const change of growth.changes) {
    const set = plannedSetOf(draft, change);
    if (set) set.weight = change.to;
  }
}

/** Deshace solo lo que sigue como lo dejó la subida: lo editado después se respeta. */
export function revertGrowth(draft: Routine, growth: RoutineGrowth): void {
  for (const change of growth.changes) {
    const set = plannedSetOf(draft, change);
    if (!set || set.weight !== change.to) continue;
    if (change.from === undefined) delete set.weight;
    else set.weight = change.from;
  }
}

const MAX_NAMES = 3;

export function growthText(growth: RoutineGrowth, profileOf: ProfileLookup, unit: Unit): string {
  const best = new Map<string, WeightChange>();
  for (const change of growth.changes) {
    const key = change.exerciseId ?? change.exerciseName;
    const known = best.get(key);
    if (!known || compareLoad(change.to, known.to, profileOf(change.exerciseId)) > 0) {
      best.set(key, change);
    }
  }
  const items = [...best.values()].map(
    (c) => `${c.exerciseName} (${fmtLoadUnit(c.to, profileOf(c.exerciseId), unit)})`,
  );
  const rest = items.length - MAX_NAMES;
  const list = items.slice(0, MAX_NAMES).join(', ');
  return `⬆️ «${growth.routineName}» sube de peso: ${list}${
    rest > 0 ? ` y ${plural(rest, 'ejercicio más', 'ejercicios más')}` : ''
  }.`;
}

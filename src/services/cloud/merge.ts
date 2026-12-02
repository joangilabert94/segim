import type { Exercise, Routine, Session, Settings } from '../../models';
import { doneSetsCount } from '../stats';
import { hash64 } from './hash';
import { exerciseToRow, routineToRows, sessionToRows, settingsToRow } from './mappers';

export interface SyncData {
  routines: Routine[];
  exercises: Exercise[];
  sessions: Session[];
  settings: Settings;
}

export type RemoteData = Omit<SyncData, 'settings'> & { settings: Settings | null };

/** Huella de la última versión de cada cosa que este dispositivo y la nube tuvieron en común. */
export interface SyncBase {
  routines: Map<string, string>;
  exercises: Map<string, string>;
  sessions: Map<string, string>;
  settings?: string;
}

// Subida a medias: no se sabe qué quedó en la nube, así que la versión local siempre manda.
export const IN_DOUBT = '?';

export const emptyBase = (): SyncBase => ({
  routines: new Map(),
  exercises: new Map(),
  sessions: new Map(),
});

// Redondeo a los decimales de las columnas numeric: si no, 22.6796 y 22.68 serían un cambio eterno.
const print = (value: unknown): string =>
  hash64(
    JSON.stringify(value, (_key, item: unknown) =>
      typeof item === 'number' ? Math.round(item * 100) / 100 : item,
    ),
  );

// Se compara la forma de fila, no el objeto: el orden de las claves cambia al volver de la nube.
// Las fechas quedan fuera porque Postgres las reformatea y updated_at lo reescribe un trigger.
export const printRoutine = (routine: Routine): string =>
  print(routineToRows({ ...routine, createdAt: '', updatedAt: '' }, ''));
export const printExercise = (exercise: Exercise): string =>
  print(exerciseToRow({ ...exercise, createdAt: '' }, ''));
export const printSession = (session: Session): string => print(sessionToRows(session, ''));
export const printSettings = (settings: Settings): string => print(settingsToRow(settings, ''));

const printAll = <T extends { id: string }>(items: T[], printOne: (item: T) => string) =>
  new Map(items.map((item) => [item.id, printOne(item)]));

export function baseOf(data: RemoteData): SyncBase {
  return {
    routines: printAll(data.routines, printRoutine),
    exercises: printAll(data.exercises, printExercise),
    sessions: printAll(data.sessions, printSession),
    ...(data.settings ? { settings: printSettings(data.settings) } : {}),
  };
}

function mergeList<T extends { id: string }>(
  base: Map<string, string>,
  local: T[],
  remote: T[],
  printOne: (item: T) => string,
  withoutBase: (mine: T, theirs: T) => T = (mine) => mine,
): T[] {
  const pending = new Map(remote.map((item) => [item.id, item]));
  const merged: T[] = [];

  for (const mine of local) {
    const theirs = pending.get(mine.id);
    pending.delete(mine.id);
    const known = base.get(mine.id);
    const minePrint = printOne(mine);

    if (!theirs) {
      if (known !== minePrint) merged.push(mine);
      continue;
    }
    const theirsPrint = printOne(theirs);
    if (minePrint === theirsPrint) merged.push(mine);
    else if (known === undefined) merged.push(withoutBase(mine, theirs));
    else merged.push(known === minePrint ? theirs : mine);
  }

  for (const theirs of pending.values()) {
    const known = base.get(theirs.id);
    const deletedHere =
      known !== undefined && (known === IN_DOUBT || known === printOne(theirs));
    if (!deletedHere) merged.push(theirs);
  }
  return merged;
}

// Sin versión común no se sabe cuál es más nueva: perder series marcadas es lo que más duele.
const moreDone = (mine: Session, theirs: Session): Session =>
  doneSetsCount(theirs) > doneSetsCount(mine) ? theirs : mine;

/**
 * Lo que solo cambió en un lado se queda con ese cambio; si cambió en los dos, manda lo local.
 * Lo que no cambia conserva su referencia, para no repintar ni reescribir de más.
 */
export function mergeData(base: SyncBase, local: SyncData, remote: RemoteData): SyncData {
  return {
    routines: mergeList(base.routines, local.routines, remote.routines, printRoutine),
    exercises: mergeList(base.exercises, local.exercises, remote.exercises, printExercise),
    sessions: mergeList(base.sessions, local.sessions, remote.sessions, printSession, moreDone),
    settings:
      remote.settings && base.settings === printSettings(local.settings)
        ? remote.settings
        : local.settings,
  };
}

export function sameData(a: SyncData, b: SyncData): boolean {
  const sameList = (x: unknown[], y: unknown[]) =>
    x.length === y.length && x.every((item, index) => item === y[index]);
  return (
    sameList(a.routines, b.routines) &&
    sameList(a.exercises, b.exercises) &&
    sameList(a.sessions, b.sessions) &&
    printSettings(a.settings) === printSettings(b.settings)
  );
}

interface StoredBase {
  userId: string;
  routines: Record<string, string>;
  exercises: Record<string, string>;
  sessions: Record<string, string>;
  settings?: string;
}

// Una sola clave y no una por cuenta: los datos locales son de la última cuenta conectada, y
// compararlos con la base de otra haría pasar por borrado todo lo que no es suyo.
const BASE_KEY = 'segim-cloud-base';

export function loadBase(userId: string): SyncBase {
  try {
    const stored = JSON.parse(localStorage.getItem(BASE_KEY) ?? 'null') as StoredBase | null;
    if (!stored || stored.userId !== userId) return emptyBase();
    return {
      routines: new Map(Object.entries(stored.routines)),
      exercises: new Map(Object.entries(stored.exercises)),
      sessions: new Map(Object.entries(stored.sessions)),
      settings: stored.settings,
    };
  } catch {
    return emptyBase();
  }
}

export function saveBase(userId: string, base: SyncBase): void {
  const stored: StoredBase = {
    userId,
    routines: Object.fromEntries(base.routines),
    exercises: Object.fromEntries(base.exercises),
    sessions: Object.fromEntries(base.sessions),
    settings: base.settings,
  };
  try {
    localStorage.setItem(BASE_KEY, JSON.stringify(stored));
  } catch {
    // Una base atrasada haría pasar por cambio local lo que ya está subido: mejor ninguna.
    forgetBase();
  }
}

export function forgetBase(): void {
  try {
    localStorage.removeItem(BASE_KEY);
  } catch {
    // sin almacenamiento no hay nada que olvidar
  }
}

import type { Exercise, Routine, Session, Settings } from '../../models';
import { DEFAULT_SETTINGS } from '../../models';
import { doneSetsCount } from '../stats';
import { hash64 } from './hash';
import type { RemoteSettings } from './mappers';
import { exerciseToRow, routineToRows, sessionToRows, settingsToRow } from './mappers';

export interface SyncData {
  routines: Routine[];
  exercises: Exercise[];
  sessions: Session[];
  settings: Settings;
}

export type RemoteData = Omit<SyncData, 'settings'> & { settings: RemoteSettings | null };

/** Huella de la última versión de cada cosa que este dispositivo y la nube tuvieron en común. */
export interface SyncBase {
  routines: Map<string, string>;
  exercises: Map<string, string>;
  sessions: Map<string, string>;
  settings?: string;
  palettes?: string;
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
// La descarga solo entra en la huella si está marcada: las bases guardadas por versiones que no la
// conocían no la traen, y parecería que aquí ha cambiado todo el historial.
export const printSession = (session: Session): string => {
  const rows = sessionToRows(session, '');
  return print({ ...rows, session: { ...rows.session, deload: rows.session.deload || undefined } });
};
// Las paletas, aparte: las bases guardadas por versiones que no las subían no las traen, y en la
// misma huella parecería que aquí han cambiado todos los ajustes.
export const printSettings = (settings: RemoteSettings): string => {
  const row = settingsToRow(settings, '');
  delete row.light_palette;
  delete row.dark_palette;
  return print(row);
};
// Las de fábrica y ninguna son lo mismo: así un dispositivo que nunca las tocó no las sube.
export const printPalettes = (settings: RemoteSettings): string =>
  print([
    settings.lightPalette ?? DEFAULT_SETTINGS.lightPalette,
    settings.darkPalette ?? DEFAULT_SETTINGS.darkPalette,
  ]);

const printAll = <T extends { id: string }>(items: T[], printOne: (item: T) => string) =>
  new Map(items.map((item) => [item.id, printOne(item)]));

export function baseOf(data: RemoteData): SyncBase {
  return {
    routines: printAll(data.routines, printRoutine),
    exercises: printAll(data.exercises, printExercise),
    sessions: printAll(data.sessions, printSession),
    ...(data.settings ? baseOfSettings(data.settings) : {}),
  };
}

export function baseOfSettings(settings: RemoteSettings): Pick<SyncBase, 'settings' | 'palettes'> {
  return { settings: printSettings(settings), palettes: printPalettes(settings) };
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

function mergeSettings(
  base: SyncBase,
  local: Settings,
  remote: RemoteSettings | null,
): Settings {
  if (!remote) return local;
  const minePrint = printPalettes(local);
  // Sin versión común, las de fábrica no son una elección: ceden ante las de otro dispositivo.
  const known = base.palettes ?? printPalettes(DEFAULT_SETTINGS);
  const palettes: RemoteSettings = known === minePrint ? remote : local;
  return {
    ...(base.settings === printSettings(local) ? remote : local),
    lightPalette: palettes.lightPalette ?? local.lightPalette,
    darkPalette: palettes.darkPalette ?? local.darkPalette,
  };
}

/**
 * Lo que solo cambió en un lado se queda con ese cambio; si cambió en los dos, manda lo local.
 * Lo que no cambia conserva su referencia, para no repintar ni reescribir de más.
 */
export function mergeData(base: SyncBase, local: SyncData, remote: RemoteData): SyncData {
  return {
    routines: mergeList(base.routines, local.routines, remote.routines, printRoutine),
    exercises: mergeList(base.exercises, local.exercises, remote.exercises, printExercise),
    sessions: mergeList(base.sessions, local.sessions, remote.sessions, printSession, moreDone),
    settings: mergeSettings(base, local.settings, remote.settings),
  };
}

export function sameData(a: SyncData, b: SyncData): boolean {
  const sameList = (x: unknown[], y: unknown[]) =>
    x.length === y.length && x.every((item, index) => item === y[index]);
  return (
    sameList(a.routines, b.routines) &&
    sameList(a.exercises, b.exercises) &&
    sameList(a.sessions, b.sessions) &&
    printSettings(a.settings) === printSettings(b.settings) &&
    printPalettes(a.settings) === printPalettes(b.settings)
  );
}

interface StoredBase {
  userId: string;
  routines: Record<string, string>;
  exercises: Record<string, string>;
  sessions: Record<string, string>;
  settings?: string;
  palettes?: string;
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
      palettes: stored.palettes,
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
    palettes: base.palettes,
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

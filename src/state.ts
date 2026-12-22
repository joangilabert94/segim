import { useEffect, useState } from 'preact/hooks';
import type { Exercise, LoadType, Routine, RoutineDay, Session, Settings, Unit } from './models';
import { DEFAULT_SETTINGS, deepClone, newId } from './models';
import * as db from './db/idb';
import { buildFreeSession, buildSessionFromDay } from './services/session';
import {
  mergeDuplicateExercises,
  pickOrCreateExercise,
  seedCatalogFromRoutines,
  linkRoutinesToCatalog,
  repairExerciseLinks,
} from './services/catalog';
import { normalizeName } from './services/previousSession';
import { convertExercises, convertRoutines, convertSessions, convertWeight } from './services/units';
import { profileLookup } from './services/load';
import {
  applyGrowth,
  growthText,
  revertGrowth,
  routineGrowth,
  type RoutineGrowth,
} from './services/routineGrowth';
import { applyTheme } from './theme';
import { pushNotice } from './services/notices';
import {
  buildRoutinesFile,
  downloadRoutinesFile,
  mergeRoutines,
  parseRoutinesFile,
  sessionsOfRoutines,
} from './services/share';
export interface AppState {
  routines: Routine[];
  exercises: Exercise[];
  sessions: Session[]; // ordenadas por fecha descendente
  settings: Settings;
  loaded: boolean;
  loadError?: string;
}

let state: AppState = {
  routines: [],
  exercises: [],
  sessions: [],
  settings: DEFAULT_SETTINGS,
  loaded: false,
};

const listeners = new Set<() => void>();

export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function notifyListeners(): void {
  listeners.forEach((fn) => fn());
}

export function getState(): AppState {
  return state;
}

function setState(patch: Partial<AppState>): void {
  state = { ...state, ...patch };
  // Aquí y no en cada acción, para que ninguna vía (cargar, importar, borrar) se salte el tema.
  if (patch.settings) applyTheme(patch.settings);
  listeners.forEach((fn) => fn());
}

export function useStore(): AppState {
  const [, setTick] = useState(0);
  useEffect(() => subscribe(() => setTick((t) => t + 1)), []);
  return state;
}

export function sortSessions(sessions: Session[]): Session[] {
  return [...sessions].sort((a, b) => b.date.localeCompare(a.date));
}

const logError = (what: string, err: unknown) => {
  console.error(`No se pudo ${what}`, err);
  pushNotice(
    `No se pudo ${what} en este dispositivo. Si se repite, exporta una copia desde Ajustes.`,
    'error',
  );
};

export async function loadState(): Promise<void> {
  try {
    const [rawRoutines, exercises, sessions, settings] = await Promise.all([
      db.loadRoutines(),
      db.loadExercises(),
      db.loadSessions(),
      db.loadSettings(),
    ]);
    const seeded = seedCatalogFromRoutines(exercises, rawRoutines);
    // Antes de reparar vínculos, para que lo que apuntaba a cualquier duplicado converja en uno.
    const deduped = mergeDuplicateExercises(seeded);
    const catalog = deduped.exercises;
    const linked = linkRoutinesToCatalog(rawRoutines, catalog);
    const repaired = repairExerciseLinks(linked.routines, sessions, catalog);
    if (catalog !== exercises || deduped.changed) {
      db.saveExercises(catalog).catch((e) => logError('guardar el catálogo', e));
    }
    if (linked.changed || repaired.changedRoutines) {
      db.saveRoutines(repaired.routines).catch((e) => logError('guardar las rutinas', e));
    }
    for (const sessionId of repaired.changedSessionIds) {
      const changed = repaired.sessions.find((s) => s.id === sessionId);
      if (changed) {
        db.saveSession(changed).catch((e) => logError('guardar la sesión', e));
      }
    }
    setState({
      routines: repaired.routines,
      exercises: catalog,
      sessions: sortSessions(repaired.sessions),
      settings,
      loaded: true,
    });
  } catch (err) {
    console.error('No se pudo cargar los datos', err);
    setState({
      loaded: true,
      loadError:
        'Para no perderlos, no se guarda ningún cambio hasta poder leerlos. Reinténtalo o cierra la app y vuelve a abrirla; si se repite, importa una copia desde Ajustes o borra los datos para empezar de cero.',
    });
  }
}

// Sin haber podido leer lo guardado, escribir lo que hay en memoria lo borraría.
function persist(what: string, write: () => Promise<void>): void {
  if (state.loadError) {
    pushNotice(
      'No se ha guardado el cambio: antes hay que poder leer los datos de este dispositivo.',
      'error',
    );
    return;
  }
  write().catch((e) => logError(what, e));
}

function persistRoutines(): void {
  persist('guardar las rutinas', () => db.saveRoutines(state.routines));
}

function persistSettings(): void {
  persist('guardar los ajustes', () => db.saveSettings(state.settings));
}

export function getRoutine(id: string): Routine | undefined {
  return state.routines.find((r) => r.id === id);
}

export function createRoutine(): Routine {
  const now = new Date().toISOString();
  const routine: Routine = {
    id: newId(),
    name: 'Nueva rutina',
    days: [{ id: newId(), name: 'Día 1', exercises: [] }],
    archived: false,
    createdAt: now,
    updatedAt: now,
  };
  setState({ routines: [...state.routines, routine] });
  persistRoutines();
  return routine;
}

export function upsertRoutine(routine: Routine): void {
  const exists = state.routines.some((r) => r.id === routine.id);
  setState({
    routines: exists
      ? state.routines.map((r) => (r.id === routine.id ? routine : r))
      : [...state.routines, routine],
  });
  persistRoutines();
}

export function patchRoutine(id: string, mutate: (draft: Routine) => void): Routine | undefined {
  const current = getRoutine(id);
  if (!current) return undefined;
  const draft = deepClone(current);
  mutate(draft);
  draft.updatedAt = new Date().toISOString();
  upsertRoutine(draft);
  return draft;
}

export function deleteRoutine(id: string): void {
  setState({
    routines: state.routines.filter((r) => r.id !== id),
    settings:
      state.settings.activeRoutineId === id
        ? { ...state.settings, activeRoutineId: undefined }
        : state.settings,
  });
  persistRoutines();
  persistSettings();
}

function persistExercises(): void {
  persist('guardar el catálogo', () => db.saveExercises(state.exercises));
}

export function getExercise(id: string): Exercise | undefined {
  return state.exercises.find((e) => e.id === id);
}

export function ensureExercise(name: string, muscleGroup?: string): Exercise {
  const exercise = pickOrCreateExercise(state.exercises, name, muscleGroup);
  if (!state.exercises.some((e) => e.id === exercise.id)) {
    setState({ exercises: [...state.exercises, exercise] });
    persistExercises();
  }
  return exercise;
}

/** Tipo de carga, unilateral e incremento propio: solo viven en el catálogo. */
export function setExerciseTraining(
  id: string,
  patch: { load?: LoadType; unilateral?: boolean; increment?: number | null },
): void {
  setState({
    exercises: state.exercises.map((ex) => {
      if (ex.id !== id) return ex;
      const next: Exercise = { ...ex };
      if (patch.load !== undefined) {
        if (patch.load === 'external') delete next.load;
        else next.load = patch.load;
      }
      if (patch.unilateral !== undefined) {
        if (patch.unilateral) next.unilateral = true;
        else delete next.unilateral;
      }
      if (patch.increment !== undefined) {
        if (patch.increment === null) delete next.increment;
        else next.increment = patch.increment;
      }
      return next;
    }),
  });
  persistExercises();
}

export function applyExerciseDefinition(
  id: string,
  patch: { name?: string; muscleGroup?: string },
): boolean {
  const name = patch.name?.trim() || undefined;
  const muscleChanged = patch.muscleGroup !== undefined;
  const muscle = patch.muscleGroup?.trim() || undefined;

  if (
    name &&
    state.exercises.some(
      (ex) => ex.id !== id && normalizeName(ex.name) === normalizeName(name),
    )
  ) {
    return false;
  }

  const apply = <T extends { exerciseId?: string; name: string; muscleGroup?: string }>(item: T): T => {
    if (item.exerciseId !== id) return item;
    return {
      ...item,
      ...(name ? { name } : {}),
      ...(muscleChanged ? { muscleGroup: muscle } : {}),
    };
  };

  // Catálogo y rutinas, no sesiones: el historial conserva su nombre de origen.
  setState({
    exercises: state.exercises.map((ex) =>
      ex.id === id
        ? {
            ...ex,
            ...(name ? { name } : {}),
            ...(muscleChanged ? { muscleGroup: muscle } : {}),
          }
        : ex,
    ),
    routines: state.routines.map((r) => ({
      ...r,
      days: r.days.map((d) => ({
        ...d,
        exercises: d.exercises.map((e) => apply(e)),
      })),
    })),
  });
  persistExercises();
  persistRoutines();
  return true;
}

export function deleteExerciseFromCatalog(id: string): void {
  const exercises = state.exercises.filter((e) => e.id !== id);
  const repaired = repairExerciseLinks(state.routines, state.sessions, exercises);
  setState({
    exercises,
    routines: repaired.routines,
    sessions: repaired.sessions,
  });
  persistExercises();
  if (repaired.changedRoutines) persistRoutines();
  for (const sessionId of repaired.changedSessionIds) {
    const changed = repaired.sessions.find((s) => s.id === sessionId);
    if (changed) persistSession(changed);
  }
}

export function updateSettings(patch: Partial<Settings>): void {
  const settings = { ...state.settings, ...patch };
  setState({ settings });
  persistSettings();
}

export function setUnit(unit: Unit): void {
  if (unit === state.settings.unit) return;
  const from = state.settings.unit;
  const routines = convertRoutines(state.routines, from, unit);
  const sessions = convertSessions(state.sessions, from, unit);
  const exercises = convertExercises(state.exercises, from, unit);
  const { bodyweight } = state.settings;
  const settings: Settings = {
    ...state.settings,
    unit,
    progressionIncrement: convertWeight(state.settings.progressionIncrement, from, unit),
    ...(bodyweight !== undefined ? { bodyweight: convertWeight(bodyweight, from, unit) } : {}),
  };
  setState({ routines, sessions, settings, exercises });
  persistRoutines();
  persistExercises();
  persistSettings();
  sessions.forEach(persistSession);
}

function persistSession(session: Session): void {
  persist('guardar la sesión', () => db.saveSession(session));
}

export function getSession(id: string): Session | undefined {
  return state.sessions.find((s) => s.id === id);
}

export function currentSession(): Session | undefined {
  return state.sessions.find((s) => s.status === 'in-progress');
}

export function patchSession(id: string, mutate: (draft: Session) => void): Session | undefined {
  const current = getSession(id);
  if (!current) return undefined;
  const draft = deepClone(current);
  mutate(draft);
  const next = state.sessions.map((s) => (s.id === id ? draft : s));
  setState({ sessions: next });
  persistSession(draft);
  return draft;
}

/** La rutina de la sesión (o la activa, si es libre) sube a las mejores marcas recientes. */
function growRoutineAfter(session: Session): RoutineGrowth | undefined {
  // En una descarga se bajan los pesos a propósito: no es momento de volver a subirlos.
  if (session.deload) return undefined;
  const routine =
    getRoutine(session.routineId ?? '') ?? getRoutine(state.settings.activeRoutineId ?? '');
  if (!routine) return undefined;
  const growth = routineGrowth(
    routine,
    state.sessions,
    profileLookup(state.exercises, state.settings),
  );
  if (growth) patchRoutine(routine.id, (draft) => applyGrowth(draft, growth));
  return growth;
}

export function undoRoutineGrowth(growth: RoutineGrowth): void {
  patchRoutine(growth.routineId, (draft) => revertGrowth(draft, growth));
}

export function closeCurrentSession(): Session | undefined {
  const active = currentSession();
  if (!active) return undefined;
  const result = finalizeSession(active.id);
  if (result?.growth) {
    const { growth } = result;
    pushNotice(
      growthText(growth, profileLookup(state.exercises, state.settings), state.settings.unit),
      'ok',
      { ms: 12_000, action: { label: 'Deshacer', run: () => undoRoutineGrowth(growth) } },
    );
  }
  return result?.session;
}

export function startSessionFromDay(routine: Routine, day: RoutineDay): Session {
  closeCurrentSession();
  // Cerrar la anterior puede haber subido los pesos de esta misma rutina.
  const current = getRoutine(routine.id) ?? routine;
  const session = buildSessionFromDay(
    current,
    current.days.find((d) => d.id === day.id) ?? day,
    state.sessions,
    state.exercises,
    undefined,
    state.settings,
  );
  setState({ sessions: sortSessions([...state.sessions, session]) });
  persistSession(session);
  return session;
}

export function startFreeSession(): Session {
  closeCurrentSession();
  const session = buildFreeSession();
  setState({ sessions: sortSessions([...state.sessions, session]) });
  persistSession(session);
  return session;
}

export function finalizeSession(
  id: string,
): { session: Session; growth?: RoutineGrowth } | undefined {
  const session = patchSession(id, (s) => {
    s.status = 'completed';
  });
  if (!session) return undefined;
  const growth = growRoutineAfter(session);
  return { session, ...(growth ? { growth } : {}) };
}

export function setSessionDate(id: string, date: string): Session | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
  // Una sola notificación y con el array ya ordenado (evita un render intermedio desordenado).
  const current = getSession(id);
  if (!current) return undefined;
  const updated: Session = { ...deepClone(current), date };
  setState({ sessions: sortSessions(state.sessions.map((s) => (s.id === id ? updated : s))) });
  persistSession(updated);
  return updated;
}

export function setSessionDeload(id: string, deload: boolean): void {
  patchSession(id, (s) => {
    if (deload) s.deload = true;
    else delete s.deload;
  });
}

export function reopenSession(id: string): Session | undefined {
  closeCurrentSession();
  const reopened = patchSession(id, (s) => {
    s.status = 'in-progress';
  });
  return reopened;
}

export function deleteSession(id: string): void {
  setState({ sessions: state.sessions.filter((s) => s.id !== id) });
  persist('borrar la sesión', () => db.removeSession(id));
}

export function exportRoutines(
  includeSessions = false,
  routineIds?: string[],
): { routines: number; sessions: number } {
  const selected = routineIds
    ? state.routines.filter((r) => routineIds.includes(r.id))
    : state.routines;
  if (selected.length === 0) {
    throw new Error('No hay rutinas para exportar.');
  }
  const sessions = includeSessions ? sessionsOfRoutines(selected, state.sessions) : [];
  downloadRoutinesFile(buildRoutinesFile(selected, state.exercises, new Date(), sessions));
  return { routines: selected.length, sessions: sessions.length };
}

export function importRoutines(text: string): {
  added: number;
  skipped: number;
  exercisesAdded: number;
  sessionsAdded: number;
} {
  const file = parseRoutinesFile(text);
  const merged = mergeRoutines(state.routines, state.exercises, file, state.sessions);
  if (merged.added > 0 || merged.exercisesAdded > 0) {
    setState({ routines: merged.routines, exercises: merged.exercises });
    persistRoutines();
    persistExercises();
  }
  if (merged.sessionsAdded > 0) {
    const before = new Set(state.sessions.map((s) => s.id));
    setState({ sessions: sortSessions(merged.sessions) });
    for (const session of merged.sessions) {
      if (!before.has(session.id)) persistSession(session);
    }
  }
  return {
    added: merged.added,
    skipped: merged.skipped,
    exercisesAdded: merged.exercisesAdded,
    sessionsAdded: merged.sessionsAdded,
  };
}

/** Devuelve si los datos quedaron guardados en el dispositivo. */
export function replaceAll(data: {
  routines: Routine[];
  exercises?: Exercise[];
  sessions: Session[];
  settings: Settings;
}): Promise<boolean> {
  const deduped = mergeDuplicateExercises(data.exercises ?? []);
  const routines = data.routines;
  const repaired = repairExerciseLinks(routines, data.sessions, deduped.exercises);
  setState({
    routines: repaired.routines,
    exercises: deduped.exercises,
    sessions: sortSessions(repaired.sessions),
    settings: { ...DEFAULT_SETTINGS, ...data.settings },
    loadError: undefined,
  });
  return db
    .replaceAllData({
      routines: state.routines,
      exercises: state.exercises,
      sessions: state.sessions,
      settings: state.settings,
    })
    .then(
      () => true,
      (e) => {
        logError('importar la copia', e);
        return false;
      },
    );
}

export function clearAllData(): void {
  setState({
    routines: [],
    exercises: [],
    sessions: [],
    settings: DEFAULT_SETTINGS,
    loadError: undefined,
  });
  db.clearAll().catch((e) => logError('borrar los datos', e));
}

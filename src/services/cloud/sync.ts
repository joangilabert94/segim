import type { Exercise, Routine, Session, Settings } from '../../models';
import { cloudClient } from './client';
import { stableUuid } from './hash';
import type { RemoteData } from './merge';
import {
  exerciseToRow,
  exercisesFromRows,
  type ExerciseRow,
  type PerformedSetRow,
  type PlannedSetRow,
  type RoutineDayRow,
  type RoutineExerciseRow,
  type RoutineRow,
  routineToRows,
  routinesFromRows,
  type SessionEntryRow,
  type SessionRow,
  sessionToRows,
  sessionsFromRows,
  settingsFromRow,
  type SettingsRow,
  settingsToRow,
} from './mappers';

interface QueryError {
  message: string;
}

function fail(error: QueryError | null, what: string): void {
  if (error) throw new Error(`No se pudo ${what}: ${error.message}`);
}

function rows<T>(result: { data: unknown; error: QueryError | null }, what: string): T[] {
  fail(result.error, what);
  return (result.data ?? []) as T[];
}

const PAGE_SIZE = 1_000;

// PostgREST corta cada respuesta (1000 filas por defecto) sin dar error: sin paginar, a un
// historial largo le faltarían series.
async function readAll<T>(table: string, what: string): Promise<T[]> {
  const all: T[] = [];
  for (;;) {
    const result = await cloudClient()
      .from(table)
      .select('*', { count: 'exact' })
      .order('id')
      .range(all.length, all.length + PAGE_SIZE - 1);
    const page = rows<T>(result, what);
    all.push(...page);
    if (page.length === 0 || all.length >= (result.count ?? 0)) return all;
  }
}

/** Descarga todo lo del usuario (el RLS deja pasar solo sus filas). */
export async function cloudPull(): Promise<RemoteData> {
  const [routines, days, routineExercises, planned, sessions, entries, performed, settingsResult] =
    await Promise.all([
      readAll<RoutineRow>('routines', 'leer las rutinas'),
      readAll<RoutineDayRow>('routine_days', 'leer los días'),
      readAll<RoutineExerciseRow>('routine_exercises', 'leer los ejercicios de rutina'),
      readAll<PlannedSetRow>('planned_sets', 'leer las series planeadas'),
      readAll<SessionRow>('sessions', 'leer las sesiones'),
      readAll<SessionEntryRow>('session_entries', 'leer los ejercicios de la sesión'),
      readAll<PerformedSetRow>('performed_sets', 'leer las series hechas'),
      cloudClient().from('settings').select('*').limit(1),
    ]);
  // El último: otro dispositivo sube el catálogo antes que lo que lo usa, y leerlo a la vez
  // podría dejar ejercicios sin su vínculo.
  const exercises = await readAll<ExerciseRow>('exercises', 'leer el catálogo');
  const settingsRow = rows<SettingsRow>(settingsResult, 'leer los ajustes')[0];

  return {
    routines: routinesFromRows({ routines, days, exercises: routineExercises, sets: planned }),
    exercises: exercisesFromRows(exercises),
    sessions: sessionsFromRows({ sessions, entries, sets: performed }),
    settings: settingsRow ? settingsFromRow(settingsRow) : null,
  };
}

/**
 * Guarda una rutina entera. Los hijos (días, ejercicios y series) se reescriben completos:
 * es más simple que calcular diferencias y en la app no tienen id propio que conservar.
 */
export async function cloudPushRoutine(routine: Routine, userId: string): Promise<void> {
  const c = cloudClient();
  const payload = routineToRows(routine, userId);

  const saved = await c.from('routines').upsert(payload.routine, { onConflict: 'user_id,id' });
  fail(saved.error, 'guardar la rutina');

  // El borrado de los días arrastra en cascada sus ejercicios y series planificadas.
  const cleared = await c
    .from('routine_days')
    .delete()
    .eq('routine_id', routine.id)
    .eq('user_id', userId);
  fail(cleared.error, 'guardar los días');

  if (payload.days.length > 0) {
    fail((await c.from('routine_days').insert(payload.days)).error, 'guardar los días');
  }
  if (payload.exercises.length > 0) {
    fail(
      (await c.from('routine_exercises').insert(payload.exercises)).error,
      'guardar los ejercicios de la rutina',
    );
  }
  if (payload.sets.length > 0) {
    fail((await c.from('planned_sets').insert(payload.sets)).error, 'guardar las series planeadas');
  }
}

export async function cloudDeleteRoutines(ids: string[], userId: string): Promise<void> {
  if (ids.length === 0) return;
  fail(
    (await cloudClient().from('routines').delete().in('id', ids).eq('user_id', userId)).error,
    'borrar las rutinas',
  );
}

/**
 * Las filas hijas llevan un id que sale de su posición, así que repetir una subida cortada a
 * medias escribe encima en vez de duplicar, y la nube nunca pasa por «sesión sin series».
 */
export async function cloudPushSession(session: Session, userId: string): Promise<void> {
  const c = cloudClient();
  const payload = sessionToRows(session, userId);
  const entryId = (entry: number) => stableUuid(`${session.id}/${entry}`);
  const entries = payload.entries.map((entry) => ({ ...entry, id: entryId(entry.position) }));
  const sets = payload.sets.map(({ entry_position, ...set }) => ({
    ...set,
    id: stableUuid(`${session.id}/${entry_position}/${set.position}`),
    session_entry_id: entryId(entry_position),
  }));
  const idList = (items: { id: string }[]) => `(${items.map((item) => item.id).join(',')})`;

  fail(
    (await c.from('sessions').upsert(payload.session, { onConflict: 'user_id,id' })).error,
    'guardar la sesión',
  );

  let spareEntries = c
    .from('session_entries')
    .delete()
    .eq('session_id', session.id)
    .eq('user_id', userId);
  if (entries.length > 0) spareEntries = spareEntries.not('id', 'in', idList(entries));
  fail((await spareEntries).error, 'guardar los ejercicios de la sesión');
  if (entries.length === 0) return;

  fail(
    (await c.from('session_entries').upsert(entries, { onConflict: 'user_id,id' })).error,
    'guardar los ejercicios de la sesión',
  );

  let spareSets = c
    .from('performed_sets')
    .delete()
    .in('session_entry_id', entries.map((entry) => entry.id))
    .eq('user_id', userId);
  if (sets.length > 0) spareSets = spareSets.not('id', 'in', idList(sets));
  fail((await spareSets).error, 'guardar las series hechas');
  if (sets.length === 0) return;

  fail(
    (await c.from('performed_sets').upsert(sets, { onConflict: 'user_id,id' })).error,
    'guardar las series hechas',
  );
}

export async function cloudDeleteSessions(ids: string[], userId: string): Promise<void> {
  if (ids.length === 0) return;
  fail(
    (await cloudClient().from('sessions').delete().in('id', ids).eq('user_id', userId)).error,
    'borrar las sesiones',
  );
}

export async function cloudPushExercises(list: Exercise[], userId: string): Promise<void> {
  if (list.length === 0) return;
  const payload = list.map((exercise) => exerciseToRow(exercise, userId));
  fail(
    (await cloudClient().from('exercises').upsert(payload, { onConflict: 'user_id,id' })).error,
    'guardar el catálogo',
  );
}

export async function cloudDeleteExercises(ids: string[], userId: string): Promise<void> {
  if (ids.length === 0) return;
  fail(
    (await cloudClient().from('exercises').delete().in('id', ids).eq('user_id', userId)).error,
    'borrar ejercicios del catálogo',
  );
}

export async function cloudPushSettings(settings: Settings, userId: string): Promise<void> {
  fail(
    (
      await cloudClient()
        .from('settings')
        .upsert(settingsToRow(settings, userId), { onConflict: 'user_id' })
    ).error,
    'guardar los ajustes',
  );
}

async function remoteIds(table: string, userId: string): Promise<string[]> {
  const result = await cloudClient().from(table).select('id').eq('user_id', userId);
  return rows<{ id: string }>(result, `leer ${table}`).map((row) => row.id);
}

async function prune(table: string, keep: Set<string>, userId: string): Promise<void> {
  const stale = (await remoteIds(table, userId)).filter((id) => !keep.has(id));
  if (stale.length === 0) return;
  fail(
    (await cloudClient().from(table).delete().in('id', stale).eq('user_id', userId)).error,
    `limpiar ${table}`,
  );
}

/** Sube el estado completo. Se usa al conectar y al resolver el primer conflicto. */
export async function cloudPushAll(
  data: { routines: Routine[]; exercises: Exercise[]; sessions: Session[]; settings: Settings },
  userId: string,
): Promise<void> {
  await cloudPushExercises(data.exercises, userId);
  for (const routine of data.routines) await cloudPushRoutine(routine, userId);
  for (const session of data.sessions) await cloudPushSession(session, userId);

  // Al final, para no borrar una fila que todavía referencia una rutina recién subida.
  await prune('exercises', new Set(data.exercises.map((e) => e.id)), userId);
  await prune('routines', new Set(data.routines.map((r) => r.id)), userId);
  await prune('sessions', new Set(data.sessions.map((s) => s.id)), userId);

  await cloudPushSettings(data.settings, userId);
}

const REALTIME_TABLES = [
  'exercises',
  'routines',
  'routine_days',
  'routine_exercises',
  'planned_sets',
  'sessions',
  'session_entries',
  'performed_sets',
  'settings',
] as const;

/** Avisa de cualquier cambio del usuario (el RLS filtra lo que no es suyo). */
export function subscribeRemoteChanges(onChange: () => void): () => void {
  const c = cloudClient();
  let channel = c.channel(`segim-sync-${Math.random().toString(36).slice(2, 10)}`);
  for (const table of REALTIME_TABLES) {
    channel = channel.on(
      'postgres_changes',
      { event: '*', schema: 'public', table },
      () => onChange(),
    );
  }
  channel.subscribe();
  return () => {
    void c.removeChannel(channel);
  };
}

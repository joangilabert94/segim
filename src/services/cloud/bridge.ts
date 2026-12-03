import { useEffect, useState } from 'preact/hooks';
import { clearAllData, getState, replaceAll, subscribe } from '../../state';
import { isCloudConfigured } from './config';
import { cloudClient, isOfflineAuthError } from './client';
import { diffEntities } from './mappers';
import {
  baseOf,
  emptyBase,
  forgetBase,
  IN_DOUBT,
  loadBase,
  mergeData,
  printExercise,
  printRoutine,
  printSession,
  printSettings,
  type RemoteData,
  sameData,
  saveBase,
  type SyncBase,
  type SyncData,
} from './merge';
import {
  cloudDeleteExercises,
  cloudDeleteRoutines,
  cloudDeleteSessions,
  cloudPull,
  cloudPushAll,
  cloudPushExercises,
  cloudPushRoutine,
  cloudPushSession,
  cloudPushSettings,
  subscribeRemoteChanges,
} from './sync';

export type CloudPhase = 'off' | 'loading' | 'signed-out' | 'choice' | 'ready' | 'error';

export interface CloudStatus {
  phase: CloudPhase;
  email?: string;
  lastSyncAt?: string;
  message?: string;
  busy: boolean;
}

let status: CloudStatus = { phase: 'off', busy: false };
const listeners = new Set<() => void>();

function setStatus(patch: Partial<CloudStatus>): void {
  status = { ...status, ...patch };
  listeners.forEach((fn) => fn());
}

export function subscribeCloud(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function useCloud(): CloudStatus {
  const [, setTick] = useState(0);
  useEffect(() => subscribeCloud(() => setTick((tick) => tick + 1)), []);
  return status;
}

let userId: string | null = null;
let attached = false;
let base: SyncBase = emptyBase();
let unsubscribeStore: (() => void) | null = null;
let unsubscribeRemote: (() => void) | null = null;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let pullTimer: ReturnType<typeof setTimeout> | null = null;
let suppressPullUntil = 0;
let applying = false;
let needsPull = false;
let syncQueued = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryAttempts = 0;
let wakeBound = false;
let signOuts = 0;

const PUSH_DELAY_MS = 1_200;
const PUSH_RETRY_DELAY_MS = 5_000;
const PULL_DELAY_MS = 600;
const SUPPRESS_PULL_MS = 3_000;
const PUSH_AUTO_RETRY_BASE_MS = 5_000;
const PUSH_AUTO_RETRY_MAX_MS = 60_000;
const PUSH_AUTO_MAX_ATTEMPTS = 20; // ~ con backoff, varios minutos de reintentos en segundo plano

// Marca de que ESTE dispositivo ya resolvió la reconciliación inicial con la cuenta.
// Sin ella, attach() vería "los dos lados tienen datos" en cada recarga (y los dos lados
// tienen datos siempre, desde el primer sync) y preguntaría en cada arranque, dejando la
// fase en 'choice' y la sincronización automática muerta hasta pulsar el botón a mano.
const linkedKey = (userId: string) => `segim-cloud-linked:${userId}`;

function isLinked(userId: string): boolean {
  try {
    return localStorage.getItem(linkedKey(userId)) === '1';
  } catch {
    return false;
  }
}

function markLinked(userId: string): void {
  try {
    localStorage.setItem(linkedKey(userId), '1');
  } catch {
    // sin almacenamiento (modo privado): se preguntará en cada arranque, como antes
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : 'No se pudo hablar con la nube.';
}

function hasData(data: { routines: unknown[]; sessions: unknown[]; exercises: unknown[] }): boolean {
  return data.routines.length > 0 || data.sessions.length > 0 || data.exercises.length > 0;
}

function localData(): SyncData {
  const s = getState();
  return { routines: s.routines, exercises: s.exercises, sessions: s.sessions, settings: s.settings };
}

let queue: Promise<unknown> = Promise.resolve();

// Subidas y bajadas de una en una: una bajada que se cruza con una subida propia trae filas de
// antes o de mitad de la subida, y parecerían cambios hechos en otro dispositivo.
function exclusive(job: () => Promise<void>): Promise<void> {
  const run = queue.then(job);
  queue = run.catch(() => undefined);
  return run;
}

// La nube no guarda paletas: las de este dispositivo sobreviven a los ajustes remotos.
function withLocalPalettes(remote: RemoteData, local: SyncData): RemoteData {
  if (!remote.settings) return remote;
  const { lightPalette, darkPalette } = local.settings;
  return { ...remote, settings: { ...remote.settings, lightPalette, darkPalette } };
}

/** Lo local se lee aquí, ya descargado lo remoto: lo editado durante la descarga cuenta. */
async function applyRemote(uid: string, downloaded: RemoteData): Promise<void> {
  const local = localData();
  const remote = withLocalPalettes(downloaded, local);
  // Nunca vaciar el dispositivo porque la nube esté vacía: se rellena la nube.
  if (!hasData(remote) && hasData(local)) base = emptyBase();

  const merged = mergeData(base, local, remote);
  const next = baseOf(remote);
  base = next;
  let saved = true;
  if (!sameData(merged, local)) {
    let saving: Promise<boolean>;
    applying = true;
    try {
      saving = replaceAll(merged);
    } finally {
      applying = false;
    }
    saved = await saving;
  }
  // Si lo bajado no llegó al disco, al reabrir lo viejo pasaría por un cambio local.
  if (saved && userId === uid) saveBase(uid, next);
}

function pendingChanges(data: SyncData) {
  const routines = diffEntities(base.routines, data.routines, (r) => r.id, printRoutine);
  const sessions = diffEntities(base.sessions, data.sessions, (s) => s.id, printSession);
  const exercises = diffEntities(base.exercises, data.exercises, (e) => e.id, printExercise);
  const changes = {
    routines: [...routines.added, ...routines.changed],
    sessions: [...sessions.added, ...sessions.changed],
    exercises: [...exercises.added, ...exercises.changed],
    settings: base.settings !== printSettings(data.settings),
    removedRoutines: routines.removed,
    removedSessions: sessions.removed,
    removedExercises: exercises.removed,
  };
  const any = Object.values(changes).some((item) =>
    typeof item === 'boolean' ? item : item.length > 0,
  );
  return any ? changes : null;
}

async function pushPending(uid: string): Promise<void> {
  const data = localData();
  const changes = pendingChanges(data);
  if (!changes) return;

  for (const item of changes.routines) base.routines.set(item.id, IN_DOUBT);
  for (const item of changes.sessions) base.sessions.set(item.id, IN_DOUBT);
  for (const item of changes.exercises) base.exercises.set(item.id, IN_DOUBT);
  if (changes.settings) base.settings = IN_DOUBT;
  saveBase(uid, base);

  suppressPullUntil = Date.now() + SUPPRESS_PULL_MS;
  await cloudPushExercises(changes.exercises, uid);
  for (const routine of changes.routines) await cloudPushRoutine(routine, uid);
  await cloudDeleteRoutines(changes.removedRoutines, uid);
  for (const session of changes.sessions) await cloudPushSession(session, uid);
  await cloudDeleteSessions(changes.removedSessions, uid);
  if (changes.settings) await cloudPushSettings(data.settings, uid);
  // Al final: mientras una fila lo referencie, Postgres rechaza borrar un ejercicio.
  await cloudDeleteExercises(changes.removedExercises, uid);
  suppressPullUntil = Date.now() + SUPPRESS_PULL_MS;

  if (userId !== uid) return;
  base = baseOf(data);
  saveBase(uid, base);
}

function startListeners(): void {
  if (!unsubscribeStore) unsubscribeStore = subscribe(onLocalChange);
  if (!unsubscribeRemote) unsubscribeRemote = subscribeRemoteChanges(onRemoteChange);
}

function clearRetry(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  retryAttempts = 0;
}

// Tras un fallo, se reintenta solo (con backoff): un corte de red ya no deja la nube
// desactualizada hasta que el usuario vuelva a tocar algo o pulse «Sincronizar ahora».
function scheduleRetry(): void {
  if (retryAttempts >= PUSH_AUTO_MAX_ATTEMPTS) return;
  if (retryTimer) clearTimeout(retryTimer);
  const delay = Math.min(PUSH_AUTO_RETRY_BASE_MS * 2 ** retryAttempts, PUSH_AUTO_RETRY_MAX_MS);
  retryAttempts += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (attached) requestSync(true);
    else void startCloud();
  }, delay);
}

function stopListeners(): void {
  if (pushTimer) clearTimeout(pushTimer);
  if (pullTimer) clearTimeout(pullTimer);
  pushTimer = null;
  pullTimer = null;
  needsPull = false;
  clearRetry();
  unsubscribeStore?.();
  unsubscribeRemote?.();
  unsubscribeStore = null;
  unsubscribeRemote = null;
}

function onLocalChange(): void {
  // Los cambios que llegan de la nube no se devuelven a la nube.
  if (applying || !attached) return;
  if (pushTimer) clearTimeout(pushTimer);
  const delay = status.phase === 'error' ? PUSH_RETRY_DELAY_MS : PUSH_DELAY_MS;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    requestSync(false);
  }, delay);
}

function onRemoteChange(): void {
  // Los eventos que provocan nuestras propias subidas llegan unos segundos después:
  // no se descartan, se aplaza la bajada a que termine la ventana de supresión.
  const wait = Math.max(0, suppressPullUntil - Date.now());
  if (pullTimer) clearTimeout(pullTimer);
  pullTimer = setTimeout(
    () => {
      pullTimer = null;
      requestSync(true);
    },
    wait > 0 ? wait + 100 : PULL_DELAY_MS,
  );
}

function synced(): void {
  clearRetry();
  setStatus({
    phase: 'ready',
    busy: false,
    lastSyncAt: new Date().toISOString(),
    message: undefined,
  });
}

function failed(err: unknown): void {
  needsPull = true;
  setStatus({ phase: 'error', busy: false, message: messageOf(err) });
  scheduleRetry();
}

function requestSync(pull: boolean): void {
  needsPull ||= pull;
  if (syncQueued) return;
  syncQueued = true;
  void exclusive(async () => {
    syncQueued = false;
    const uid = userId;
    if (!uid || !attached) return;
    const pullNow = needsPull;
    needsPull = false;
    try {
      if (pullNow) {
        const remote = await cloudPull();
        if (userId !== uid) return;
        await applyRemote(uid, remote);
      }
      await pushPending(uid);
      if (userId === uid) synced();
    } catch (err) {
      if (userId === uid) failed(err);
    }
  });
}

// Al recuperar la red o volver a la app no se espera al siguiente reintento, y se recogen los
// avisos de realtime que se perdieron mientras tanto.
function wake(): void {
  if (document.visibilityState === 'hidden') return;
  if (status.phase !== 'ready' && status.phase !== 'error') return;
  clearRetry();
  if (attached) requestSync(true);
  else void startCloud();
}

function bindWake(): void {
  if (wakeBound || typeof window === 'undefined') return;
  wakeBound = true;
  window.addEventListener('online', wake);
  document.addEventListener('visibilitychange', wake);
}

async function finishAttach(uid: string): Promise<void> {
  attached = true;
  startListeners();
  markLinked(uid);
  await pushPending(uid);
  if (userId === uid) synced();
}

function attach(uid: string, email: string | undefined): Promise<void> {
  if (userId !== uid) {
    userId = uid;
    attached = false;
    base = loadBase(uid);
  }
  if (getState().loadError) {
    // Lo que no se pudo leer sigue en el disco: guardar encima lo de la nube lo borraría. Y sin
    // base, porque lo que no está en memoria no es que se haya borrado.
    base = emptyBase();
    setStatus({
      phase: 'error',
      busy: false,
      email,
      message:
        'No se pudieron leer los datos de este dispositivo y, para no perderlos, no se sincroniza. Cierra la app y vuelve a abrirla.',
    });
    return Promise.resolve();
  }
  setStatus({ phase: 'loading', busy: true, email, message: undefined });
  return exclusive(async () => {
    if (userId !== uid) return;
    try {
      const remote = await cloudPull();
      if (userId !== uid) return;
      const local = localData();
      if (hasData(remote) && hasData(local) && !isLinked(uid)) {
        // Dos orígenes con datos por primera vez: no se pisa ninguno sin que el usuario elija.
        setStatus({ phase: 'choice', busy: false });
        return;
      }
      // Un dispositivo vacío (nuevo, o que perdió sus datos) no es que se haya borrado todo.
      if (!hasData(local)) base = { ...emptyBase(), settings: printSettings(local.settings) };
      await applyRemote(uid, remote);
      if (userId === uid) await finishAttach(uid);
    } catch (err) {
      if (userId === uid) failed(err);
    }
  });
}

/** Se llama al arrancar la app: retoma la sesión guardada, si la hay. */
export async function startCloud(): Promise<void> {
  if (!isCloudConfigured()) {
    setStatus({ phase: 'off', busy: false });
    return;
  }
  bindWake();
  setStatus({ phase: 'loading', busy: true, message: undefined });
  const started = signOuts;
  try {
    const { data, error } = await cloudClient().auth.getSession();
    if (started !== signOuts) return;
    if (error && isOfflineAuthError(error)) throw error;
    if (!data.session) {
      setStatus({ phase: 'signed-out', busy: false, email: undefined });
      return;
    }
    await attach(data.session.user.id, data.session.user.email ?? undefined);
  } catch (err) {
    if (started === signOuts) failed(err);
  }
}

function authError(text: string): string {
  const lower = text.toLowerCase();
  if (lower.includes('invalid login credentials')) return 'Correo o contraseña incorrectos.';
  if (lower.includes('email not confirmed')) return 'Confirma tu correo antes de entrar.';
  if (lower.includes('already registered')) return 'Ese correo ya tiene una cuenta.';
  if (lower.includes('password should be')) return 'La contraseña necesita al menos 6 caracteres.';
  if (lower.includes('unable to validate email')) return 'Ese correo no parece válido.';
  if (lower.includes('rate limit') || lower.includes('too many')) {
    return 'Demasiados intentos. Espera un momento.';
  }
  return text;
}

export async function cloudSignIn(email: string, password: string): Promise<void> {
  setStatus({ busy: true, message: undefined });
  try {
    const { data, error } = await cloudClient().auth.signInWithPassword({ email, password });
    if (error) {
      setStatus({ phase: 'signed-out', busy: false, message: authError(error.message) });
      return;
    }
    await attach(data.user.id, data.user.email ?? undefined);
  } catch (err) {
    setStatus({ phase: 'signed-out', busy: false, message: messageOf(err) });
  }
}

export async function cloudSignUp(email: string, password: string): Promise<void> {
  setStatus({ busy: true, message: undefined });
  try {
    const { data, error } = await cloudClient().auth.signUp({ email, password });
    if (error) {
      setStatus({ phase: 'signed-out', busy: false, message: authError(error.message) });
      return;
    }
    if (!data.session) {
      setStatus({
        phase: 'signed-out',
        busy: false,
        message: 'Cuenta creada. Confirma el correo que te hemos enviado y vuelve a entrar.',
      });
      return;
    }
    await attach(data.user!.id, data.user!.email ?? undefined);
  } catch (err) {
    setStatus({ phase: 'signed-out', busy: false, message: messageOf(err) });
  }
}

export async function cloudSignOut(): Promise<void> {
  signOuts += 1;
  stopListeners();
  userId = null;
  attached = false;
  base = emptyBase();
  // Sin sesión lo que se borre o importe no se sigue: al volver se suman los dos lados.
  forgetBase();
  setStatus({
    phase: 'signed-out',
    busy: false,
    email: undefined,
    lastSyncAt: undefined,
    message: undefined,
  });
  try {
    // Solo este dispositivo, y así la sesión se descarta aunque no haya red.
    await cloudClient().auth.signOut({ scope: 'local' });
  } catch {
    // Solo falta avisar al servidor: aquí la sesión ya no está.
  }
}

export function isSignedIn({ phase }: CloudStatus): boolean {
  return phase !== 'off' && phase !== 'signed-out';
}

export function importBackup(data: SyncData): void {
  const unread = getState().loadError !== undefined;
  // Lo que no se pudo leer no es que se haya borrado: sin base, la copia se suma a la nube; con
  // ella, lo que la copia no trae se borraría también de la nube. La de memoria ya está vacía.
  if (unread) forgetBase();
  void replaceAll(data);
  if (unread) void startCloud();
}

/** Cierra antes la sesión: si no, el borrado subiría a la nube o la nube lo desharía. */
export function clearThisDevice(): void {
  if (isSignedIn(status)) void cloudSignOut();
  clearAllData();
}

/** Sin datos en ninguno de los dos lados deja de haber conflicto. */
export async function resolveCloudChoice(choice: 'cloud' | 'local'): Promise<void> {
  const uid = userId;
  if (!uid) return;
  setStatus({ busy: true, message: undefined });
  const chosen = localData();
  await exclusive(async () => {
    try {
      if (choice === 'local') {
        await cloudPushAll(chosen, uid);
        if (userId !== uid) return;
        base = baseOf(chosen);
        saveBase(uid, base);
      } else {
        const remote = await cloudPull();
        if (userId !== uid) return;
        // Lo que había al elegir cuenta como ya sincronizado y cede ante la nube.
        base = baseOf(chosen);
        await applyRemote(uid, remote);
      }
      if (userId === uid) await finishAttach(uid);
    } catch (err) {
      if (userId === uid) failed(err);
    }
  });
}

export function cloudSyncNow(): void {
  if (!userId) return;
  setStatus({ busy: true, message: undefined });
  requestSync(true);
}

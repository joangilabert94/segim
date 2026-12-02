import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/models';
import { DEFAULT_SETTINGS } from '../src/models';
import { FakeSupabase } from './helpers/fakeSupabase';

let server: FakeSupabase;
const disk = new Map<IDBValidKey, unknown>();

vi.mock('idb-keyval', () => ({
  get: vi.fn(async (key: IDBValidKey) => disk.get(key)),
  set: vi.fn(async (key: IDBValidKey, value: unknown) => void disk.set(key, value)),
  del: vi.fn(async (key: IDBValidKey) => void disk.delete(key)),
  keys: vi.fn(async () => [...disk.keys()]),
  setMany: vi.fn(async (entries: [IDBValidKey, unknown][]) => {
    for (const [key, value] of entries) disk.set(key, value);
  }),
  delMany: vi.fn(async (keys: IDBValidKey[]) => {
    for (const key of keys) disk.delete(key);
  }),
}));
vi.mock('../src/theme', () => ({ applyTheme: vi.fn() }));
vi.mock('../src/services/notices', () => ({ pushNotice: vi.fn() }));
vi.mock('../src/services/cloud/config', () => ({ isCloudConfigured: () => true }));
vi.mock('../src/services/cloud/client', () => ({
  cloudClient: () => server.client,
  isOfflineAuthError: (error: unknown) => (error as { offline?: boolean })?.offline === true,
}));

const workout = (id = 's1', done = [false, false, false]): Session => ({
  id,
  date: '2026-12-01',
  dayName: 'Torso 1',
  status: 'in-progress',
  entries: [
    {
      exerciseName: 'Press banca',
      sets: done.map((value) => ({ weight: 100, reps: 5, done: value })),
    },
  ],
});

type Bridge = typeof import('../src/services/cloud/bridge');
type State = typeof import('../src/state');
let bridge: Bridge;
let state: State;

/** Cierra y vuelve a abrir la app: la memoria se pierde, el disco no. */
async function openApp(): Promise<void> {
  vi.clearAllTimers();
  vi.resetModules();
  state = await import('../src/state');
  bridge = await import('../src/services/cloud/bridge');
  await state.loadState();
}

const marks = (id = 's1') => state.getSession(id)?.entries[0]?.sets.map((set) => set.done);

const cloudMarks = (id = 's1') => {
  const entries = server.rows('session_entries').filter((row) => row.session_id === id);
  return server
    .rows('performed_sets')
    .filter((row) => entries.some((entry) => entry.id === row.session_entry_id))
    .sort((a, b) => Number(a.position) - Number(b.position))
    .map((row) => row.done);
};

const mark = (index: number, done = true, id = 's1') =>
  state.patchSession(id, (draft) => {
    draft.entries[0].sets[index].done = done;
  });

const settle = (ms = 30_000) => vi.advanceTimersByTimeAsync(ms);

async function linkedWith(...sessions: Session[]): Promise<void> {
  for (const session of sessions) disk.set(`session:${session.id}`, session);
  disk.set('settings', DEFAULT_SETTINGS);
  await openApp();
  void bridge.startCloud();
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  server = new FakeSupabase();
  disk.clear();
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('una serie marcada no se desmarca', () => {
  it('si se marca mientras la app arranca con mala cobertura', async () => {
    await linkedWith(workout());
    await openApp();
    server.before = () => new Promise((resolve) => setTimeout(resolve, 2_000));
    void bridge.startCloud();
    await settle(3_000);
    mark(0);
    await settle(120_000);

    expect(marks()).toEqual([true, false, false]);
    expect((disk.get('session:s1') as Session).entries[0].sets[0].done).toBe(true);
    expect(cloudMarks()).toEqual([true, false, false]);
  });

  it('si se marca mientras se descarga la nube tras un aviso de realtime', async () => {
    await linkedWith(workout());
    server.after = ({ op }) =>
      op === 'select' ? new Promise((resolve) => setTimeout(resolve, 5_000)) : undefined;
    server.emit();
    await settle(2_000);
    mark(0);
    await settle(120_000);

    expect(marks()).toEqual([true, false, false]);
    expect(cloudMarks()).toEqual([true, false, false]);
  });

  it('si se marca mientras se está subiendo otra', async () => {
    await linkedWith(workout());
    server.before = () => new Promise((resolve) => setTimeout(resolve, 1_500));
    mark(0);
    await settle(4_000);
    mark(1);
    server.emit();
    await settle(120_000);

    expect(marks()).toEqual([true, true, false]);
    expect(cloudMarks()).toEqual([true, true, false]);
  });

  it('si la subida se corta a medias y se cierra y reabre la app', async () => {
    await linkedWith(workout());
    server.before = ({ op, table }) => {
      if (op === 'upsert' && table === 'performed_sets') throw new Error('Failed to fetch');
    };
    mark(0);
    await settle(3_000);
    await openApp();
    server.before = () => undefined;
    void bridge.startCloud();
    await settle();

    expect(marks()).toEqual([true, false, false]);
    expect(cloudMarks()).toEqual([true, false, false]);
  });

  it('si se cierra la app antes de que dé tiempo a subirla', async () => {
    await linkedWith(workout());
    mark(0);
    await settle(100);
    await openApp();
    void bridge.startCloud();
    await settle();

    expect(marks()).toEqual([true, false, false]);
    expect(cloudMarks()).toEqual([true, false, false]);
  });

  it('si se entrena sin cobertura desde que se abre la app', async () => {
    await linkedWith(workout());
    await openApp();
    server.before = () => {
      throw new Error('Failed to fetch');
    };
    void bridge.startCloud();
    await settle(5_000);
    mark(0);
    mark(1);
    await settle(60_000);
    server.before = () => undefined;
    await settle(120_000);

    expect(marks()).toEqual([true, true, false]);
    expect(cloudMarks()).toEqual([true, true, false]);
  });

  it('si otro dispositivo atrasado abre la app y sincroniza', async () => {
    await linkedWith(workout());
    const phone = { disk: new Map(disk), base: localStorage.getItem('segim-cloud-base')! };
    mark(0);
    await settle();
    expect(cloudMarks()).toEqual([true, false, false]);

    disk.clear();
    phone.disk.forEach((value, key) => disk.set(key, value));
    localStorage.setItem('segim-cloud-base', phone.base);
    await openApp();
    void bridge.startCloud();
    await settle();

    expect(cloudMarks()).toEqual([true, false, false]);
    expect(marks()).toEqual([true, false, false]);
  });

  it('si el dispositivo aún no tiene base común y la nube va por delante', async () => {
    await linkedWith(workout());
    mark(0);
    await settle();
    localStorage.removeItem('segim-cloud-base');
    disk.set('session:s1', workout());
    await openApp();
    void bridge.startCloud();
    await settle();

    expect(marks()).toEqual([true, false, false]);
  });
});

describe('fusión con la nube', () => {
  const editInCloud = (session: string, patch: Record<string, unknown>) =>
    Object.assign(server.rows('sessions').find((row) => row.id === session)!, patch);

  it('lo que cambia en otro dispositivo llega sin perder lo de este', async () => {
    await linkedWith(workout('s1'), { ...workout('s2'), status: 'completed' });
    server.after = ({ op }) =>
      op === 'select' ? new Promise((resolve) => setTimeout(resolve, 5_000)) : undefined;
    editInCloud('s2', { day_name: 'Pierna' });
    server.emit();
    await settle(2_000);
    mark(0);
    await settle(120_000);

    expect(state.getSession('s2')?.dayName).toBe('Pierna');
    expect(marks()).toEqual([true, false, false]);
    expect(cloudMarks()).toEqual([true, false, false]);
  });

  it('desmarcar a propósito también se respeta tras una subida cortada', async () => {
    await linkedWith(workout('s1', [true, false, false]));
    server.after = ({ op, table }) => {
      if (op === 'upsert' && table === 'performed_sets') throw new Error('Failed to fetch');
    };
    mark(1);
    await settle(2_000);
    mark(1, false);
    server.after = () => undefined;
    await settle(60_000);

    expect(marks()).toEqual([true, false, false]);
    expect(cloudMarks()).toEqual([true, false, false]);
  });

  it('sin cambios, arrancar no escribe nada en la nube', async () => {
    await linkedWith(workout('s1'), { ...workout('s2'), status: 'completed' });
    server.log = [];
    await openApp();
    void bridge.startCloud();
    await settle();

    expect(server.log.filter(({ op }) => op !== 'select')).toEqual([]);
  });

  it('los borrados viajan en los dos sentidos', async () => {
    await linkedWith(workout('s1'), { ...workout('s2'), status: 'completed' });
    state.deleteSession('s2');
    await openApp();
    void bridge.startCloud();
    await settle();
    expect(server.rows('sessions').map((row) => row.id)).toEqual(['s1']);

    server.remove('sessions', (row) => row.id === 's1');
    server.rows('sessions').push({ id: 'otra', date: '2026-12-01', day_name: 'X', status: 'completed' });
    server.emit();
    await settle();
    expect(state.getState().sessions.map((item) => item.id)).toEqual(['otra']);
  });

  it('un dispositivo que perdió sus datos no vacía la nube', async () => {
    await linkedWith(workout());
    disk.clear();
    await openApp();
    void bridge.startCloud();
    await settle();

    expect(server.rows('sessions')).toHaveLength(1);
    expect(state.getState().sessions).toHaveLength(1);
  });

  it('una nube vacía no vacía el dispositivo', async () => {
    await linkedWith(workout());
    server.remove('sessions', () => true);
    server.emit();
    await settle();

    expect(state.getState().sessions).toHaveLength(1);
    expect(cloudMarks()).toEqual([false, false, false]);
  });

  it('un historial de más de 1000 series baja entero', async () => {
    const history = Array.from({ length: 120 }, (_, index) => ({
      ...workout(`h${index}`, Array<boolean>(10).fill(true)),
      status: 'completed' as const,
    }));
    await linkedWith(...history);
    disk.clear();
    await openApp();
    void bridge.startCloud();
    await settle();

    const sets = state.getState().sessions.flatMap((item) => item.entries.flatMap((e) => e.sets));
    expect(sets).toHaveLength(1_200);
  });

  it('repetir una subida no duplica series, ni las que subió una versión anterior', async () => {
    await linkedWith(workout());
    server.remove('session_entries', () => true);
    server.rows('session_entries').push({ id: 'vieja', user_id: 'u1', session_id: 's1', exercise_name: 'Press banca', position: 0 });
    for (const position of [0, 1, 2]) {
      server.rows('performed_sets').push({ id: `v${position}`, user_id: 'u1', session_entry_id: 'vieja', position, weight: 100, reps: 5, done: false });
    }
    mark(0);
    await settle();
    mark(1);
    await settle();

    expect(server.rows('session_entries')).toHaveLength(1);
    expect(cloudMarks()).toEqual([true, true, false]);
  });

  it('borrar un ejercicio en uso no atasca la sincronización', async () => {
    const used = workout();
    used.entries[0].exerciseId = 'ex1';
    disk.set('exercises', [{ id: 'ex1', name: 'Press banca', createdAt: '2026-01-01T00:00:00.000Z' }]);
    await linkedWith(used);
    expect(server.rows('session_entries')[0].exercise_id).toBe('ex1');

    state.deleteExerciseFromCatalog('ex1');
    await settle();
    mark(0);
    await settle();

    expect(server.rows('exercises')).toEqual([]);
    expect(cloudMarks()).toEqual([true, false, false]);
  });

  it('sin fila de ajustes en la nube se conservan los de este dispositivo', async () => {
    await linkedWith(workout());
    state.updateSettings({ bodyweight: 80 });
    await settle();
    server.tables.set('settings', []);
    server.emit();
    await settle();

    expect(state.getState().settings.bodyweight).toBe(80);
  });
});

describe('arranque sin red', () => {
  it('no poder renovar el token no cierra la sesión, y se recupera solo', async () => {
    await linkedWith(workout());
    const online = server.authResult;
    await openApp();
    server.authResult = { data: { session: null }, error: { offline: true, message: 'sin red' } };
    void bridge.startCloud();
    await settle(2_000);
    mark(0);
    server.authResult = online;
    await settle(60_000);

    expect(cloudMarks()).toEqual([true, false, false]);
  });
});

describe('cuentas', () => {
  it('cambiar de cuenta y volver no borra nada de la primera', async () => {
    await linkedWith(workout());
    localStorage.setItem('segim-cloud-linked:u2', '1');
    await bridge.cloudSignOut();
    const first = server.tables;
    server.tables = new Map();
    server.authResult = { data: { session: { user: { id: 'u2' } } }, error: null };
    void bridge.startCloud();
    await settle();
    state.deleteSession('s1');
    state.startFreeSession();
    await settle();
    await bridge.cloudSignOut();

    server.tables = first;
    server.authResult = { data: { session: { user: { id: 'u1' } } }, error: null };
    void bridge.startCloud();
    await settle();

    expect(server.rows('sessions').some((row) => row.id === 's1')).toBe(true);
  });
});

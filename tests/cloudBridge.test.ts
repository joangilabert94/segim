import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Routine, Session, Settings } from '../src/models';
import { DEFAULT_SETTINGS } from '../src/models';
import { printSettings } from '../src/services/cloud/merge';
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

describe('tema y paletas', () => {
  const look = () => {
    const { theme, lightPalette, darkPalette } = state.getState().settings;
    return [theme, lightPalette, darkPalette];
  };
  const cloudLook = () => {
    const row = server.rows('settings')[0];
    return [row.theme, row.light_palette, row.dark_palette];
  };
  const fromOtherDevice = async (row: Record<string, unknown>) => {
    Object.assign(server.rows('settings')[0], row);
    server.emit();
    await settle();
  };
  /** Deja la nube y este dispositivo como los dejó la última versión que no subía las paletas. */
  const beforePalettes = async (own: Partial<Settings> = {}) => {
    await linkedWith(workout());
    const stored = JSON.parse(localStorage.getItem('segim-cloud-base')!);
    delete stored.palettes;
    localStorage.setItem('segim-cloud-base', JSON.stringify(stored));
    for (const row of server.rows('settings')) {
      delete row.light_palette;
      delete row.dark_palette;
    }
    disk.set('settings', { ...DEFAULT_SETTINGS, ...own });
  };
  const reopen = async () => {
    await openApp();
    void bridge.startCloud();
    await settle();
  };

  it('lo que se elige aquí se guarda en la nube', async () => {
    await linkedWith(workout());
    state.updateSettings({ theme: 'dark', lightPalette: 'oceano' });
    await settle();
    expect(cloudLook()).toEqual(['dark', 'oceano', 'lima']);

    state.updateSettings({ darkPalette: 'ambar' });
    await settle();
    expect(cloudLook()).toEqual(['dark', 'oceano', 'ambar']);
  });

  it('lo que se elige en otro dispositivo llega a este, y se queda al reabrir', async () => {
    await linkedWith(workout());
    await fromOtherDevice({ light_palette: 'arcilla', dark_palette: 'medianoche' });
    expect(look()).toEqual(['auto', 'arcilla', 'medianoche']);

    await reopen();
    expect(look()).toEqual(['auto', 'arcilla', 'medianoche']);
    expect(cloudLook()).toEqual(['auto', 'arcilla', 'medianoche']);
  });

  it('cambiar la paleta aquí no pisa un ajuste cambiado en otro dispositivo, ni al revés', async () => {
    await linkedWith(workout());
    await openApp();
    state.updateSettings({ lightPalette: 'oceano' });
    Object.assign(server.rows('settings')[0], { bodyweight: 80 });
    void bridge.startCloud();
    await settle();
    expect(state.getState().settings).toMatchObject({ lightPalette: 'oceano', bodyweight: 80 });

    await openApp();
    state.updateSettings({ bodyweight: 82 });
    Object.assign(server.rows('settings')[0], { light_palette: 'arcilla' });
    void bridge.startCloud();
    await settle();
    expect(state.getState().settings).toMatchObject({ lightPalette: 'arcilla', bodyweight: 82 });
    expect(server.rows('settings')[0]).toMatchObject({ light_palette: 'arcilla', bodyweight: 82 });
  });

  it('un cambio de paleta cuya subida se corta no se pierde al reabrir', async () => {
    await linkedWith(workout());
    server.before = ({ table, op }) => {
      if (table === 'settings' && op === 'upsert') throw new Error('sin red');
    };
    state.updateSettings({ lightPalette: 'oceano' });
    await settle(5_000);
    server.before = () => undefined;
    await reopen();

    expect(look()[1]).toBe('oceano');
    expect(cloudLook()[1]).toBe('oceano');
  });

  it('una subida cortada tampoco se pierde si la paleta vuelve a la que había', async () => {
    await linkedWith(workout());
    // Llegó a la nube, pero la respuesta no.
    server.after = ({ table, op }) => {
      if (table === 'settings' && op === 'upsert') throw new Error('sin red');
    };
    state.updateSettings({ lightPalette: 'oceano' });
    await settle(3_000);
    expect(cloudLook()[1]).toBe('oceano');
    state.updateSettings({ lightPalette: 'salvia' });
    server.after = () => undefined;
    await reopen();

    expect(look()[1]).toBe('salvia');
    expect(cloudLook()[1]).toBe('salvia');
  });

  it('un dispositivo nuevo recibe las paletas de la cuenta', async () => {
    await linkedWith(workout());
    await fromOtherDevice({ light_palette: 'arcilla', dark_palette: 'ambar' });
    disk.clear();
    localStorage.removeItem('segim-cloud-base');
    disk.set('settings', { ...DEFAULT_SETTINGS, lightPalette: 'oceano' });
    await reopen();

    expect(look()).toEqual(['auto', 'arcilla', 'ambar']);
  });

  describe('al actualizar desde una versión que no las subía', () => {
    it('la huella de los demás ajustes es la misma que calculaba aquella versión', () => {
      const settings: Settings = { ...DEFAULT_SETTINGS, theme: 'dark', bodyweight: 80 };
      // Calculada con la v0.13.5: si cambia, al actualizar se pisarían los de otro dispositivo.
      expect(printSettings(settings)).toBe('17b6ce73bb1b8511');
      expect(printSettings({ ...settings, lightPalette: 'oceano' })).toBe('17b6ce73bb1b8511');
    });

    it('la nube recibe las de este dispositivo', async () => {
      await beforePalettes({ lightPalette: 'oceano', darkPalette: 'ambar' });
      await reopen();

      expect(look()).toEqual(['auto', 'oceano', 'ambar']);
      expect(cloudLook()).toEqual(['auto', 'oceano', 'ambar']);
    });

    it('quien nunca las tocó no las sube, y cede ante las que suba otro después', async () => {
      await beforePalettes();
      await reopen();
      expect(cloudLook()).toEqual(['auto', undefined, undefined]);

      await fromOtherDevice({ light_palette: 'arcilla', dark_palette: 'medianoche' });
      expect(look()).toEqual(['auto', 'arcilla', 'medianoche']);
    });

    it('un dispositivo nuevo conserva las suyas si la cuenta aún no tiene', async () => {
      await beforePalettes();
      disk.clear();
      localStorage.removeItem('segim-cloud-base');
      disk.set('settings', { ...DEFAULT_SETTINGS, lightPalette: 'oceano', darkPalette: 'ambar' });
      await reopen();

      expect(look()).toEqual(['auto', 'oceano', 'ambar']);
      expect(cloudLook()).toEqual(['auto', 'oceano', 'ambar']);
    });

    it('no pisa los ajustes que cambiaron mientras en otro dispositivo', async () => {
      await beforePalettes({ lightPalette: 'oceano' });
      Object.assign(server.rows('settings')[0], { theme: 'dark', bodyweight: 80 });
      await reopen();

      expect(look()).toEqual(['dark', 'oceano', 'lima']);
      expect(state.getState().settings.bodyweight).toBe(80);
      expect(server.rows('settings')[0]).toMatchObject({ theme: 'dark', bodyweight: 80 });
    });

    it('quien nunca tocó las paletas adopta las que ya haya en la nube', async () => {
      await beforePalettes();
      Object.assign(server.rows('settings')[0], {
        light_palette: 'arcilla',
        dark_palette: 'medianoche',
      });
      await reopen();

      expect(look()).toEqual(['auto', 'arcilla', 'medianoche']);
      expect(cloudLook()).toEqual(['auto', 'arcilla', 'medianoche']);
    });

    it('quien sí las eligió las conserva', async () => {
      await beforePalettes({ darkPalette: 'ambar' });
      Object.assign(server.rows('settings')[0], {
        light_palette: 'arcilla',
        dark_palette: 'medianoche',
      });
      await reopen();

      expect(look()).toEqual(['auto', 'salvia', 'ambar']);
      expect(cloudLook()).toEqual(['auto', 'salvia', 'ambar']);
    });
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

describe('borrar todos los datos de este dispositivo', () => {
  it('no toca la nube, y al volver a entrar se recupera', async () => {
    await linkedWith(workout('s1'), { ...workout('s2'), status: 'completed' });
    const account = server.authResult;
    bridge.clearThisDevice();
    await settle(120_000);
    expect(state.getState().sessions).toEqual([]);
    expect(server.rows('sessions')).toHaveLength(2);
    expect(server.rows('performed_sets')).toHaveLength(6);

    server.authResult = account;
    void bridge.startCloud();
    await settle();
    expect(state.getState().sessions).toHaveLength(2);
    expect(server.rows('sessions')).toHaveLength(2);
  });

  it('no vuelve solo al reabrir la app', async () => {
    await linkedWith(workout());
    bridge.clearThisDevice();
    await settle(300);
    await openApp();
    void bridge.startCloud();
    await settle();

    expect(state.getState().sessions).toEqual([]);
    expect(server.rows('sessions')).toHaveLength(1);
  });

  it('tampoco si se borra sin red y sin haber llegado a conectar', async () => {
    await linkedWith(workout());
    await openApp();
    server.authResult = { data: { session: null }, error: { offline: true, message: 'sin red' } };
    void bridge.startCloud();
    await settle(2_000);
    bridge.clearThisDevice();
    await settle(120_000);

    expect(server.signOutScopes).toEqual(['local']);
    expect(state.getState().sessions).toEqual([]);
    expect(server.rows('sessions')).toHaveLength(1);
  });

  it('ni si se borra mientras la app todavía está conectando', async () => {
    await linkedWith(workout());
    await openApp();
    const session = server.authResult;
    server.client.auth.getSession = () =>
      new Promise((resolve) => setTimeout(() => resolve(session), 2_000));
    void bridge.startCloud();
    await settle(500);
    bridge.clearThisDevice();
    await settle(120_000);

    expect(state.getState().sessions).toEqual([]);
    expect(server.rows('sessions')).toHaveLength(1);
  });

  it('con una subida en marcha, la nube tampoco pierde nada', async () => {
    await linkedWith(workout());
    server.before = () => new Promise((resolve) => setTimeout(resolve, 1_500));
    mark(0);
    await settle(2_000);
    bridge.clearThisDevice();
    await settle(120_000);

    expect(state.getState().sessions).toEqual([]);
    expect(cloudMarks()).toHaveLength(3);
  });
});

describe('fallo al leer los datos del dispositivo', () => {
  const openWithReadError = async () => {
    const idb = await import('idb-keyval');
    vi.mocked(idb.get).mockRejectedValueOnce(new Error('lectura'));
    vi.spyOn(console, 'error').mockImplementationOnce(() => undefined);
    await openApp();
    expect(state.getState().loadError).toBeDefined();
    void bridge.startCloud();
    await settle(120_000);
  };

  it('no borra del disco lo que aún no se había subido', async () => {
    await linkedWith(workout());
    disk.set('session:nueva', workout('nueva', [true, true, true]));
    await openWithReadError();
    expect(disk.has('session:nueva')).toBe(true);
    expect(server.rows('sessions').map((row) => row.id)).toEqual(['s1']);

    await openApp();
    void bridge.startCloud();
    await settle();
    expect(cloudMarks('nueva')).toEqual([true, true, true]);
  });

  const importCopy = () =>
    bridge.importBackup({
      routines: [],
      exercises: [],
      sessions: [workout('copia')],
      settings: DEFAULT_SETTINGS,
    });

  it('importar una copia entonces no borra de la nube lo que la copia no trae', async () => {
    await linkedWith(workout('s1'), { ...workout('s2'), status: 'completed' });
    await openWithReadError();
    importCopy();
    await settle();

    expect(server.rows('sessions').map((row) => row.id).sort()).toEqual(['copia', 's1', 's2']);
  });

  it('ni aunque se recargue antes de que sincronice', async () => {
    await linkedWith(workout('s1'), { ...workout('s2'), status: 'completed' });
    await openWithReadError();
    server.before = () => {
      throw new Error('sin red');
    };
    importCopy();
    await settle(100);
    server.before = () => undefined;
    await openApp();
    void bridge.startCloud();
    await settle();

    expect(server.rows('sessions').map((row) => row.id).sort()).toEqual(['copia', 's1', 's2']);
  });

  it('importar con todo en orden sigue sustituyendo lo que había', async () => {
    await linkedWith(workout('s1'), { ...workout('s2'), status: 'completed' });
    importCopy();
    await settle();

    expect(server.rows('sessions').map((row) => row.id)).toEqual(['copia']);
  });

  it('nada de lo que se toque entonces cambia lo guardado', async () => {
    disk.set('routines', [{ id: 'r1', name: 'Torso', days: [], archived: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }]);
    disk.set('exercises', [{ id: 'e1', name: 'Press banca', createdAt: '2026-01-01T00:00:00.000Z' }]);
    await linkedWith(workout());
    const before = structuredClone([...disk.entries()]);
    await openWithReadError();

    state.createRoutine();
    state.ensureExercise('Remo');
    state.updateSettings({ bodyweight: 80 });
    state.setUnit('lb');
    state.startFreeSession();
    state.deleteRoutine('r1');
    state.deleteExerciseFromCatalog('e1');
    state.deleteSession('s1');
    await settle();
    expect([...disk.entries()]).toEqual(before);

    const { pushNotice } = await import('../src/services/notices');
    expect(pushNotice).toHaveBeenCalledWith(expect.stringContaining('No se ha guardado'), 'error');

    await openApp();
    expect(state.getState().routines.map((item) => item.name)).toEqual(['Torso']);
    expect(state.getState().exercises.map((item) => item.name)).toEqual(['Press banca']);
    expect(state.getState().sessions.map((item) => item.id)).toEqual(['s1']);
  });

  it('tras importar una copia o borrar todo se vuelve a guardar', async () => {
    await linkedWith(workout());
    await openWithReadError();
    importCopy();
    state.createRoutine();
    await settle();
    expect(disk.get('routines')).toHaveLength(1);

    await openWithReadError();
    bridge.clearThisDevice();
    await settle();
    expect(disk.size).toBe(0);
    state.createRoutine();
    await settle();
    expect(disk.get('routines')).toHaveLength(1);
  });
});

describe('subir una rutina', () => {
  const exercise = (id: string, sets = 3) => ({
    id,
    name: `Ejercicio ${id}`,
    plannedSets: Array.from({ length: sets }, (_, index) => ({ weight: 50 + index, reps: 8 })),
  });
  const routine = (): Routine => ({
    id: 'r1',
    name: 'Torso',
    archived: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    days: [
      { id: 'd1', name: 'Día 1', exercises: [exercise('x1'), exercise('x2')] },
      { id: 'd2', name: 'Día 2', exercises: [exercise('x3')] },
    ],
  });

  async function linkedWithRoutine(): Promise<void> {
    disk.set('routines', [routine()]);
    await linkedWith(workout());
  }

  const pulled = async () => {
    const { cloudPull } = await import('../src/services/cloud/sync');
    return (await cloudPull()).routines;
  };
  const shape = (list: Routine[]) =>
    list.map((item) =>
      item.days.map((day) => [day.id, day.exercises.map((ex) => [ex.id, ex.plannedSets.length])]),
    );

  it('cortada en cualquier punto, otro dispositivo nunca la baja sin días, ejercicios ni series', async () => {
    let finished = false;
    for (let allowed = 0; !finished; allowed += 1) {
      server = new FakeSupabase();
      disk.clear();
      await linkedWithRoutine();
      let writes = 0;
      let cut = false;
      server.before = ({ op }) => {
        if (op !== 'select') writes += 1;
        if (writes > allowed) cut = true;
        if (cut) throw new Error('sin red');
      };
      state.patchRoutine('r1', (draft) => {
        draft.name = 'Torso A';
        draft.days[0].exercises[0].plannedSets[0].weight = 99;
      });
      await settle(3_000);
      finished = !cut;
      server.before = () => undefined;
      vi.clearAllTimers();

      expect(shape(await pulled()), `corte tras ${allowed} escrituras`).toEqual(shape([routine()]));
    }
  });

  it('los cambios de estructura llegan enteros a la nube', async () => {
    await linkedWithRoutine();
    state.patchRoutine('r1', (draft) => {
      const [moved] = draft.days[1].exercises.splice(0, 1);
      draft.days[0].exercises = [moved, draft.days[0].exercises[1]];
      draft.days[0].exercises[1].plannedSets.splice(0, 2);
      draft.days[1] = { id: 'd3', name: 'Día nuevo', exercises: [exercise('x4', 2)] };
    });
    await settle();

    expect(shape(await pulled())).toEqual([
      [
        ['d1', [['x3', 3], ['x2', 1]]],
        ['d3', [['x4', 2]]],
      ],
    ]);
    expect(server.rows('routine_days')).toHaveLength(2);
    expect(server.rows('routine_exercises')).toHaveLength(3);
    expect(server.rows('planned_sets')).toHaveLength(6);
  });

  it('no duplica las series que subió una versión anterior', async () => {
    await linkedWithRoutine();
    server.rows('planned_sets').forEach((row, index) => {
      row.id = `vieja${index}`;
    });
    state.patchRoutine('r1', (draft) => {
      draft.days[0].exercises[0].plannedSets[0].weight = 99;
    });
    await settle();

    expect(server.rows('planned_sets')).toHaveLength(9);
    expect((await pulled())[0].days[0].exercises[0].plannedSets[0].weight).toBe(99);
  });

  it('no se queda con el día de otra rutina que comparta id', async () => {
    await linkedWithRoutine();
    state.upsertRoutine({ ...routine(), id: 'r2', name: 'Variante importada' });
    await settle(3_000);

    expect(server.rows('routine_days').map((row) => row.routine_id)).toEqual(['r1', 'r1']);
  });
});

describe('limpiar la nube', () => {
  const done = (id: string): Session => ({ ...workout(id), status: 'completed' });
  const oldSession = (id: string) => ({
    id,
    user_id: 'u1',
    date: '2026-01-01',
    day_name: 'Vieja',
    status: 'completed',
  });

  async function chooseLocal(): Promise<void> {
    disk.set('session:s1', workout());
    disk.set('settings', DEFAULT_SETTINGS);
    await openApp();
    void bridge.startCloud();
    await settle();
    void bridge.resolveCloudChoice('local');
    await settle(120_000);
  }

  it('al subir los de este dispositivo no queda nada viejo, aunque haya más de 1000 sesiones', async () => {
    for (let i = 0; i < 1_200; i += 1) server.rows('sessions').push(oldSession(`h${i}`));
    await chooseLocal();

    expect(server.rows('sessions').map((row) => row.id)).toEqual(['s1']);
  });

  it('ni se atasca con ejercicios que usan las rutinas y sesiones que sobran', async () => {
    server.rows('exercises').push({ id: 'ex', user_id: 'u1', name: 'Remo', created_at: '2026-01-01' });
    server.rows('sessions').push(oldSession('h'));
    server.rows('session_entries').push({
      id: 'e',
      user_id: 'u1',
      session_id: 'h',
      exercise_id: 'ex',
      exercise_name: 'Remo',
      position: 0,
    });
    server.rows('routines').push({ id: 'r', user_id: 'u1', name: 'Vieja', archived: false });
    server.rows('routine_days').push({ id: 'd', user_id: 'u1', routine_id: 'r', name: 'D', position: 0 });
    server.rows('routine_exercises').push({
      id: 'x',
      user_id: 'u1',
      day_id: 'd',
      exercise_id: 'ex',
      name: 'Remo',
      position: 0,
    });
    await chooseLocal();
    mark(0);
    await settle();

    expect(server.rows('exercises')).toEqual([]);
    expect(server.rows('routines')).toEqual([]);
    expect(cloudMarks()).toEqual([true, false, false]);
  });

  it('borrar muchas sesiones de golpe no pasa del tamaño máximo de la petición', async () => {
    await linkedWith(workout(), ...Array.from({ length: 450 }, (_, index) => done(`h${index}`)));
    for (let i = 0; i < 450; i += 1) state.deleteSession(`h${i}`);
    await settle(120_000);

    expect(server.rows('sessions').map((row) => row.id)).toEqual(['s1']);
  });
});

describe('importar rutinas', () => {
  it('un ejercicio que el fichero no trae no atasca la sincronización', async () => {
    await linkedWith(workout());
    state.importRoutines(
      JSON.stringify({
        kind: 'gymrutinas-routines',
        version: 1,
        exercises: [],
        routines: [
          {
            id: 'r',
            name: 'Espalda',
            days: [
              {
                id: 'd',
                name: 'Día 1',
                exercises: [
                  { id: 'x', exerciseId: 'fantasma', name: 'Remo', plannedSets: [{ reps: 8 }] },
                ],
              },
            ],
          },
        ],
        sessions: [
          {
            ...workout('importada', [true]),
            status: 'completed',
            entries: [
              {
                exerciseId: 'fantasma',
                exerciseName: 'Remo',
                sets: [{ weight: 40, reps: 8, done: true }],
              },
            ],
          },
        ],
      }),
    );
    mark(0);
    await settle();

    expect(server.rows('routine_exercises').map((row) => row.name)).toEqual(['Remo']);
    expect(cloudMarks('importada')).toEqual([true]);
    expect(cloudMarks()).toEqual([true, false, false]);
  });
});

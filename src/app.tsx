import { useEffect, useState } from 'preact/hooks';
import { getPath, subscribePath } from './router';
import { useStore } from './state';
import { Hoy } from './views/Hoy';
import { SessionView } from './views/Session';
import { History } from './views/History';
import { SessionDetail } from './views/SessionDetail';
import { Routines } from './views/Routines';
import { RoutineEditor } from './views/RoutineEditor';
import { Exercises } from './views/Exercises';
import { SettingsView } from './views/Settings';
import { matchPath, navigate } from './router';
import { ErrorBoundary } from './components/ErrorBoundary';
import { NoticeToast } from './components/NoticeToast';

const TABS = [
  { path: '/', ico: '🏠', label: 'Hoy' },
  { path: '/rutinas', ico: '📋', label: 'Rutinas' },
  { path: '/ejercicios', ico: '💪', label: 'Ejercicios' },
  { path: '/historial', ico: '📈', label: 'Historial' },
  { path: '/ajustes', ico: '⚙️', label: 'Ajustes' },
] as const;

function usePath(): string {
  const [path, setPath] = useState(getPath());
  useEffect(() => subscribePath(setPath), []);
  return path;
}

export function App() {
  const path = usePath();
  const s = useStore();

  // Ajustes sigue accesible para importar una copia o borrar los datos.
  const blocked = s.loadError !== undefined && path !== '/ajustes';
  const inSession = path === '/sesion' && !blocked;

  let view = <NotFound />;
  if (blocked) {
    view = <LoadError />;
  } else if (path === '/') {
    view = <Hoy />;
  } else if (inSession) {
    view = <SessionView />;
  } else if (path === '/historial') {
    view = <History />;
  } else if (matchPath('/historial/:id', path)) {
    view = <SessionDetail id={matchPath('/historial/:id', path)!.id} />;
  } else if (path === '/rutinas') {
    view = <Routines />;
  } else if (matchPath('/rutinas/:id', path)) {
    view = <RoutineEditor id={matchPath('/rutinas/:id', path)!.id} />;
  } else if (path === '/ejercicios') {
    view = <Exercises />;
  } else if (path === '/ajustes') {
    view = <SettingsView />;
  }

  const activeTab =
    path === '/' ? '/' : `/${path.split('/')[1] ?? ''}`;

  return (
    <div class="app">
      <main class={inSession ? 'view view--session' : 'view'}>
        {s.loadError && !blocked && (
          <div class="inline-msg is-error" role="alert" style="margin-bottom:12px">
            No se han podido leer los datos de este dispositivo. {s.loadError}{' '}
            <button class="btn btn-sm" onClick={() => window.location.reload()}>
              Reintentar
            </button>
          </div>
        )}
        <ErrorBoundary key={path}>{view}</ErrorBoundary>
      </main>

      <NoticeToast />

      {!inSession && (
        <nav class="tabbar" aria-label="Navegación principal">
          {TABS.map((t) => (
            <button
              key={t.path}
              class={`tab ${activeTab === t.path ? 'is-active' : ''}`}
              aria-current={activeTab === t.path ? 'page' : undefined}
              onClick={() => navigate(t.path)}
            >
              <span class="tab-ico" aria-hidden="true">{t.ico}</span>
              <span class="tab-label">{t.label}</span>
            </button>
          ))}
        </nav>
      )}
    </div>
  );
}

function LoadError() {
  const s = useStore();
  return (
    <div class="empty" role="alert">
      <span class="empty-ico">⚠️</span>
      <h3>No se han podido leer los datos de este dispositivo</h3>
      <p>{s.loadError}</p>
      <div class="btn-row" style="justify-content:center">
        <button class="btn btn-primary" onClick={() => window.location.reload()}>
          Reintentar
        </button>
        <button class="btn" onClick={() => navigate('/ajustes')}>
          Ir a Ajustes
        </button>
      </div>
    </div>
  );
}

function NotFound() {
  return (
    <div class="empty">
      <span class="empty-ico">🤷</span>
      <h3>Página no encontrada</h3>
      <button class="btn btn-primary" onClick={() => navigate('/')}>
        Volver al inicio
      </button>
    </div>
  );
}

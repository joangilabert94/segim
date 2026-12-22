import { useState } from 'preact/hooks';
import { navigate } from '../router';
import { sortSessions, useStore } from '../state';
import { fmtDate, fmtMonth, fmtVolume, plural } from '../services/format';
import { lastDeload, sessionsInLast, streak, volumeInLast } from '../services/stats';
import { profileLookup } from '../services/load';
import { SessionCalendar } from '../components/SessionCalendar';
import { SessionItem } from '../components/SessionItem';
import { WeeklySets } from '../components/WeeklySets';

type HistoryViewMode = 'list' | 'calendar';

const VIEWS: { id: HistoryViewMode; label: string }[] = [
  { id: 'list', label: '☰ Lista' },
  { id: 'calendar', label: '📅 Calendario' },
];

// Fuera del componente: al volver del detalle de una sesión se conserva la vista elegida.
let rememberedView: HistoryViewMode = 'list';

export function History() {
  const s = useStore();
  const [view, setView] = useState(rememberedView);
  const changeView = (next: HistoryViewMode) => {
    rememberedView = next;
    setView(next);
  };
  const sessions = s.sessions;

  const sesiones30 = sessionsInLast(sessions, 30).length;
  const profileOf = profileLookup(s.exercises, s.settings);
  const volumen30 = volumeInLast(sessions, 30, profileOf);
  const racha = streak(sessions);
  const deload = lastDeload(sessions);

  // No depender del orden almacenado: se ordena aquí para que los meses queden
  // siempre agrupados y consecutivos.
  const ordered = sortSessions(sessions);
  const groups: { label: string; items: typeof sessions }[] = [];
  for (const ses of ordered) {
    const label = fmtMonth(ses.date);
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.items.push(ses);
    else groups.push({ label, items: [ses] });
  }

  return (
    <>
      <header class="view-head">
        <h1>
          Historial
          <span class="sub">
            {plural(sessions.length, 'sesión guardada', 'sesiones guardadas')}
          </span>
        </h1>
      </header>

      <div class="stats-row">
        <div class="stat">
          <div class="stat-value">{racha}</div>
          <div class="stat-label">Racha</div>
        </div>
        <div class="stat">
          <div class="stat-value">{sesiones30}</div>
          <div class="stat-label">30 días</div>
        </div>
        <div class="stat">
          <div class="stat-value">{fmtVolume(volumen30, s.settings.unit).split(' ')[0]}</div>
          <div class="stat-label">Volumen 30 d</div>
        </div>
      </div>

      {sessions.length > 0 && (
        <>
          <div class="deload-since">
            <span class="dot dot--deload" aria-hidden="true" />
            {deload ? (
              <span>
                <b>
                  {deload.weeks === 0
                    ? 'Menos de 1 semana'
                    : plural(deload.weeks, 'semana', 'semanas')}
                </b>{' '}
                desde la última descarga ({fmtDate(deload.date)})
              </span>
            ) : (
              <span>Aún no has marcado ninguna sesión de descarga</span>
            )}
          </div>
          <div class="section-title">Series por grupo muscular</div>
          <WeeklySets sessions={sessions} exercises={s.exercises} />
        </>
      )}

      {sessions.length === 0 ? (
        <div class="empty">
          <span class="empty-ico">📈</span>
          <h3>Aún no hay sesiones</h3>
          <p>Cuando termines tu primer entrenamiento aparecerá aquí con su fecha.</p>
          <button class="btn btn-primary" onClick={() => navigate('/')}>
            Ir a Hoy
          </button>
        </div>
      ) : (
        <>
          <div class="section-title">Sesiones</div>
          <div class="segmented segmented--full" role="group" aria-label="Ver las sesiones como">
            {VIEWS.map(({ id, label }) => (
              <button
                key={id}
                class={view === id ? 'is-active' : ''}
                aria-pressed={view === id}
                onClick={() => changeView(id)}
              >
                {label}
              </button>
            ))}
          </div>
          {view === 'calendar' ? (
            <div style="margin-top:12px">
              <SessionCalendar
                sessions={ordered}
                profileOf={profileOf}
                unit={s.settings.unit}
              />
            </div>
          ) : (
            groups.map((group) => (
              <section key={group.label}>
                <div class="month-label">{group.label}</div>
                {group.items.map((ses) => (
                  <SessionItem
                    key={ses.id}
                    session={ses}
                    profileOf={profileOf}
                    unit={s.settings.unit}
                  />
                ))}
              </section>
            ))
          )}
        </>
      )}
    </>
  );
}

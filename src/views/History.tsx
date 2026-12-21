import { navigate } from '../router';
import { sortSessions, useStore } from '../state';
import { fmtDate, fmtMonth, fmtVolume, fmtWeekday, parseISODate, plural } from '../services/format';
import { setsCount, sessionsInLast, streak, volumeInLast, volumeOf } from '../services/stats';
import { profileLookup } from '../services/load';
import { WeeklySets } from '../components/WeeklySets';

export function History() {
  const s = useStore();
  const sessions = s.sessions;

  const sesiones30 = sessionsInLast(sessions, 30).length;
  const profileOf = profileLookup(s.exercises, s.settings);
  const volumen30 = volumeInLast(sessions, 30, profileOf);
  const racha = streak(sessions);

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
        groups.map((group) => (
          <section key={group.label}>
            <div class="month-label">{group.label}</div>
            {group.items.map((ses) => {
              const d = parseISODate(ses.date);
              return (
                <button
                  key={ses.id}
                  class="list-item"
                  onClick={() => navigate(`/historial/${ses.id}`)}
                >
                  <div class="list-date">
                    <div class="d">{d.getDate()}</div>
                    <div class="w">{fmtWeekday(ses.date)}</div>
                  </div>
                  <div class="list-body">
                    <div class="title">
                      {ses.dayName}
                      {ses.note && (
                        <span class="tag-note" title={ses.note}>
                          {' '}✎
                        </span>
                      )}
                      {ses.status === 'in-progress' && (
                        <span class="chip chip--accent" style="margin-left:8px">
                          en curso
                        </span>
                      )}
                    </div>
                    <div class="sub">
                      {fmtDate(ses.date)} ·{' '}
                      {plural(ses.entries.length, 'ejercicio', 'ejercicios')} ·{' '}
                      {plural(setsCount(ses), 'serie', 'series')}
                      {ses.status === 'completed' &&
                        ` · ${fmtVolume(volumeOf(ses, profileOf), s.settings.unit)}`}
                    </div>
                  </div>
                  <span class="list-arrow">›</span>
                </button>
              );
            })}
          </section>
        ))
      )}
    </>
  );
}

import { useState } from 'preact/hooks';
import type { RoutineDay } from '../models';
import { navigate } from '../router';
import { BottomSheet } from '../components/BottomSheet';
import {
  startFreeSession,
  startSessionFromDay,
  useStore,
} from '../state';
import { suggestDay } from '../services/suggestDay';
import {
  fmtDate,
  fmtDateLong,
  fmtReps,
  fmtVolume,
  greeting,
  plural,
  todayISO,
} from '../services/format';
import { sessionsInLast, streak, volumeInLast, setsCount } from '../services/stats';
import { fmtLoad, profileLookup } from '../services/load';
import { ConfirmDialog } from '../components/ConfirmDialog';

export function Hoy() {
  const s = useStore();
  const [pending, setPending] = useState<{ target: 'day' | 'free'; dayId?: string } | null>(
    null,
  );
  const [pickOpen, setPickOpen] = useState(false);

  const active =
    s.routines.find((r) => r.id === s.settings.activeRoutineId && !r.archived) ??
    s.routines.find((r) => !r.archived);
  const day = active ? suggestDay(active, s.sessions) : undefined;
  const inProgress = s.sessions.find((x) => x.status === 'in-progress');
  const recent = s.sessions.filter((x) => x.status === 'completed').slice(0, 5);
  const plannedSets =
    day?.exercises.reduce((total, ex) => total + ex.plannedSets.length, 0) ?? 0;

  const sesiones30 = sessionsInLast(s.sessions, 30).length;
  const profileOf = profileLookup(s.exercises, s.settings);
  const volumen30 = volumeInLast(s.sessions, 30, profileOf);
  const racha = streak(s.sessions);

  const beginSessionNow = (target: 'day' | 'free', dayToStart?: RoutineDay) => {
    if (target === 'free') {
      startFreeSession();
      navigate('/sesion');
      return;
    }
    const chosen = dayToStart ?? day;
    if (!active || !chosen) return;
    startSessionFromDay(active, chosen);
    navigate('/sesion');
  };

  const requestBegin = (target: 'day' | 'free', dayToStart?: RoutineDay) => {
    if (inProgress) {
      setPending({ target, ...(dayToStart ? { dayId: dayToStart.id } : {}) });
      return;
    }
    beginSessionNow(target, dayToStart);
  };

  const handleConfirmNew = () => {
    const p = pending;
    setPending(null);
    if (!p) return;
    // La sesión libre no necesita rutina: se puede empezar aunque no haya ninguna.
    if (p.target === 'free') {
      beginSessionNow('free');
      return;
    }
    if (!active) return;
    const chosen = p.dayId ? active.days.find((d) => d.id === p.dayId) : day;
    beginSessionNow(p.target, chosen);
  };

  return (
    <>
      <header class="view-head">
        <h1>
          {greeting()}
          <span class="sub">{fmtDateLong(todayISO())}</span>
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

      {inProgress && (
        <div class="section-title">En curso</div>
      )}
      {inProgress && (
        <div class="card">
          <div class="card-title">
            🏃 {inProgress.dayName} <span class="chip chip--accent">sin finalizar</span>
          </div>
          <p class="card-sub">
            Empezada {fmtDate(inProgress.date)} ·{' '}
            {plural(setsCount(inProgress), 'serie', 'series')}
          </p>
          <div class="routine-actions">
            <button class="btn btn-primary btn-block" onClick={() => navigate('/sesion')}>
              Reanudar entrenamiento
            </button>
          </div>
        </div>
      )}

      {/* Con una sesión en curso no se propone empezar otra: al hacerlo se cerraría la actual. */}
      {!inProgress && (
        <>
        <div class="section-title">Siguiente entrenamiento</div>

        {active && day ? (
          <div class="card">
            <div class="card-title">
              🎯 {day.name}
              {active && <span class="chip">{active.name}</span>}
            </div>
            <p class="card-sub">
              {day.exercises.length === 0
                ? 'Este día todavía no tiene ejercicios.'
                : `${plural(day.exercises.length, 'ejercicio', 'ejercicios')} · ${plural(
                    plannedSets,
                    'serie planeada',
                    'series planeadas',
                  )}`}
            </p>

            {day.exercises.length > 0 && (
              <ul class="day-preview">
                {day.exercises.slice(0, 6).map((ex) => (
                  <li key={ex.id}>
                    <b>{ex.name}</b>
                    <span class="sets-n">
                      {ex.plannedSets
                        .map((p) => {
                          const load = fmtLoad(p.weight, profileOf(ex.exerciseId));
                          return p.durationSec !== undefined
                            ? `${load}×${p.durationSec}s`
                            : `${load}×${fmtReps(p.reps, p.repsMax)}`;
                        })
                        .join(', ')}
                    </span>
                  </li>
                ))}
                {day.exercises.length > 6 && (
                  <li>
                    <span>…y {day.exercises.length - 6} más</span>
                  </li>
                )}
              </ul>
            )}

            <div class="routine-actions" style="margin-top:16px">
              <button
                class="btn btn-primary btn-lg btn-block"
                disabled={day.exercises.length === 0}
                onClick={() => requestBegin('day')}
              >
                Empezar {day.name}
              </button>
              {active && active.days.length > 1 && (
                <button class="btn btn-secondary btn-block" onClick={() => setPickOpen(true)}>
                  🗓 Otro día de la rutina
                </button>
              )}
            </div>
          </div>
        ) : (
          <div class="card">
            <div class="empty" style="padding:18px 8px">
              <span class="empty-ico">📋</span>
              <h3>
                {active
                  ? 'Tu rutina no tiene días'
                  : s.routines.length > 0
                    ? 'Todas tus rutinas están archivadas'
                    : 'Crea tu primera rutina'}
              </h3>
              <p>
                {active
                  ? 'Añade un día con sus ejercicios y series para poder empezar desde aquí.'
                  : s.routines.length > 0
                    ? 'Desarchiva una rutina para recuperar el día sugerido. También puedes entrenar sin rutina.'
                    : 'Define tus días, ejercicios y las series con su peso y repeticiones.'}
              </p>
              <button
                class="btn btn-primary"
                onClick={() => navigate(active ? `/rutinas/${active.id}` : '/rutinas')}
              >
                {active ? 'Editar rutina' : s.routines.length > 0 ? 'Ver rutinas' : 'Ir a Rutinas'}
              </button>
            </div>
          </div>
        )}

        <button
          class="btn btn-block"
          style="margin-top:12px"
          onClick={() => requestBegin('free')}
        >
          Sesión libre (sin rutina)
        </button>
        </>
      )}

      <div class="section-title">Últimas sesiones</div>
      {recent.length === 0 ? (
        <p class="hint">Aún no has completado ninguna sesión.</p>
      ) : (
        recent.map((ses) => (
          <button
            key={ses.id}
            class="list-item"
            onClick={() => navigate(`/historial/${ses.id}`)}
          >
            <div class="list-date">
              <div class="d">{ses.date.slice(8, 10)}</div>
              <div class="w">{fmtDate(ses.date).split(' ')[1]}</div>
            </div>
            <div class="list-body">
              <div class="title">
                {ses.dayName}
                {ses.deload && <span class="chip chip--deload chip--inline">descarga</span>}
              </div>
              <div class="sub">
                {plural(ses.entries.length, 'ejercicio', 'ejercicios')} ·{' '}
                {plural(setsCount(ses), 'serie', 'series')}
              </div>
            </div>
            <span class="list-arrow">›</span>
          </button>
        ))
      )}

      <BottomSheet open={pickOpen} onClose={() => setPickOpen(false)} title="Empezar otro día">
        {active?.days
          .filter((d) => d.id !== day?.id)
          .map((d) => (
            <button
              class="sheet-action"
              key={d.id}
              onClick={() => {
                setPickOpen(false);
                requestBegin('day', d);
              }}
            >
              🗓 {d.name} · {plural(d.exercises.length, 'ejercicio', 'ejercicios')}
            </button>
          ))}
        <p class="hint">
          El día sugerido sigue estando en el botón de arriba; aquí solo aparecen los demás.
        </p>
      </BottomSheet>

      <ConfirmDialog
        open={pending !== null}
        title="Ya hay un entrenamiento en curso"
        message={`"${inProgress?.dayName}" se cerrará como completada para empezar el nuevo. ¿Continuar?`}
        confirmLabel="Empezar otro"
        onConfirm={handleConfirmNew}
        onCancel={() => setPending(null)}
      />
    </>
  );
}

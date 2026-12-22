import { useState } from 'preact/hooks';
import type { Exercise, PerformedSet, Session, SetMode } from '../models';
import { setModeOf } from '../models';
import { navigate } from '../router';
import {
  ensureExercise,
  finalizeSession,
  patchSession,
  setSessionDate,
  undoRoutineGrowth,
  useStore,
} from '../state';
import {
  findEntry,
  findPreviousSession,
  matchesExercise,
  refOfEntry,
} from '../services/previousSession';
import { bestSetsForExercise, recentSince, setHistoryForExercise } from '../services/bestResults';
import { lastRecentSets, suggestExercise } from '../services/doubleProgression';
import { fmtDate, fmtRelative, plural, todayISO } from '../services/format';
import { pushNotice } from '../services/notices';
import { sessionRecords } from '../services/records';
import { growthText } from '../services/routineGrowth';
import { doneSetsCount, setsCount } from '../services/stats';
import { LOAD_LABELS, profileLookup } from '../services/load';
import { SeriesRow } from '../components/SeriesRow';
import { ExercisePicker } from '../components/ExercisePicker';
import { BottomSheet } from '../components/BottomSheet';
import { DeloadToggle } from '../components/DeloadToggle';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { RestControls } from '../components/RestControls';

type SheetState =
  | null
  | { kind: 'serie'; entry: number; set: number }
  | { kind: 'serie-note'; entry: number; set: number }
  | { kind: 'entry-note'; entry: number }
  | { kind: 'session-note' }
  | { kind: 'add-exercise' };

// El rango (4-6) es solo del plan.
type SessionSetMode = Exclude<SetMode, 'range'>;

export function SessionView() {
  const s = useStore();
  const [sheet, setSheet] = useState<SheetState>(null);
  const [noteText, setNoteText] = useState('');
  const [exerciseName, setExerciseName] = useState('');
  const [pickedExercise, setPickedExercise] = useState<Exercise | null>(null);
  const [confirmDeleteSet, setConfirmDeleteSet] = useState<{ entry: number; set: number } | null>(
    null,
  );
  const [confirmDeleteEntry, setConfirmDeleteEntry] = useState<number | null>(null);
  const [dateOpen, setDateOpen] = useState(false);
  const [confirmFinish, setConfirmFinish] = useState(false);
  const [dateText, setDateText] = useState('');

  const session = s.sessions.find((x) => x.status === 'in-progress');

  if (!session) {
    return (
      <div class="empty">
        <span class="empty-ico">🏋️</span>
        <h3>No hay ningún entrenamiento en curso</h3>
        <p>Empieza uno desde la pantalla de Hoy.</p>
        <button class="btn btn-primary" onClick={() => navigate('/')}>
          Ir a Hoy
        </button>
      </div>
    );
  }

  const routine = session.routineId
    ? s.routines.find((r) => r.id === session.routineId)
    : undefined;
  const day = routine && session.dayId ? routine.days.find((d) => d.id === session.dayId) : undefined;

  const total = setsCount(session);
  const done = doneSetsCount(session);
  const profileOf = profileLookup(s.exercises, s.settings);

  const comparisons = session.entries.map((entry) => {
    const ref = refOfEntry(entry);
    // Al reabrir una sesión antigua, el "anterior" no puede ser un entrenamiento posterior.
    const prevSession = findPreviousSession(s.sessions, ref, {
      excludeId: session.id,
      maxDate: session.date,
      skipDeload: true,
    });
    const prevEntry = prevSession ? findEntry(prevSession, ref) : undefined;
    const plannedEx = day?.exercises.find((e) =>
      matchesExercise(ref, { exerciseId: e.exerciseId, name: e.name }),
    );
    const profile = profileOf(entry.exerciseId);
    // La subida de la progresión doble se ofrece aparte: los inputs llevan lo de la semana anterior.
    const suggestion = plannedEx
      ? suggestExercise(
          plannedEx.plannedSets,
          setHistoryForExercise(s.sessions, ref, {
            maxDate: session.date,
            sinceDate: recentSince(session.date),
          }),
          lastRecentSets(s.sessions, ref, session.date, session.id),
          profile,
        )
      : undefined;
    return {
      prevSession,
      prevEntry,
      plannedEx,
      profile,
      suggestion: suggestion?.progressed && !session.deload ? suggestion.sets : undefined,
    };
  });

  const patchSet = (ei: number, si: number, patch: Partial<PerformedSet>) => {
    patchSession(session.id, (draft) => {
      const target = draft.entries[ei]?.sets[si];
      if (!target) return;
      // Un valor undefined borra la clave (p. ej. al quitar un rango o una nota),
      // en vez de dejar la propiedad puesta a undefined.
      const target_ = target as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete target_[key];
        else target_[key] = value;
      }
    });
  };

  const patchEntry = (ei: number, mutate: (entry: Session['entries'][number]) => void) => {
    patchSession(session.id, (draft) => {
      if (draft.entries[ei]) mutate(draft.entries[ei]);
    });
  };

  const addSet = (ei: number) => {
    patchEntry(ei, (entry) => {
      const last = entry.sets[entry.sets.length - 1];
      entry.sets.push({
        weight: last?.weight ?? 0,
        reps: last?.reps ?? 10,
        done: false,
        extra: true,
        ...(last?.durationSec !== undefined ? { durationSec: last.durationSec } : {}),
      });
    });
  };

  const removeSet = (ei: number, si: number) => {
    patchEntry(ei, (entry) => {
      if (entry.sets.length > 1) entry.sets.splice(si, 1);
      else {
        entry.sets[0].done = false;
        entry.sets[0].note = undefined;
      }
    });
  };

  const copyPlanToSet = (ei: number, si: number) => {
    const planned = comparisons[ei].plannedEx?.plannedSets[si];
    if (!planned) return;
    patchEntry(ei, (entry) => {
      const target = entry.sets[si];
      if (!target) return;
      target.weight = planned.weight ?? target.weight;
      // La serie realizada registra reps exactas: del rango del plan se copia el mínimo.
      target.reps = planned.reps;
      delete target.repsMax;
      if (planned.durationSec !== undefined) target.durationSec = planned.durationSec;
      else delete target.durationSec;
    });
  };

  const applySetToAll = (ei: number, si: number) => {
    const source = session.entries[ei].sets[si];
    patchEntry(ei, (entry) => {
      entry.sets.forEach((set) => {
        set.weight = source.weight;
        set.reps = source.reps;
        delete set.repsMax;
        if (source.durationSec !== undefined) set.durationSec = source.durationSec;
        else delete set.durationSec;
      });
    });
  };

  const applySetMode = (ei: number, si: number, mode: SessionSetMode) => {
    patchEntry(ei, (entry) => {
      const set = entry.sets[si];
      if (!set) return;
      if (mode === 'fixed') {
        // También limpia un rango heredado de versiones antiguas.
        delete set.repsMax;
        delete set.durationSec;
      } else if (set.durationSec === undefined) {
        set.durationSec = 30;
      }
    });
  };

  const addExercise = () => {
    const name = exerciseName.trim();
    if (!name) return;
    const known =
      pickedExercise && pickedExercise.name.trim().toLowerCase() === name.toLowerCase()
        ? pickedExercise
        : ensureExercise(name);
    const ref = { exerciseId: known.id, name: known.name };
    const best = bestSetsForExercise(s.sessions, ref, {
      maxDate: session.date,
      sinceDate: recentSince(session.date),
      profile: profileOf(known.id),
    });
    const sets = best.reduce<PerformedSet[]>((acc, set) => {
      if (!set) return acc;
      acc.push({
        weight: set.weight,
        reps: set.reps,
        done: false,
        ...(set.durationSec !== undefined ? { durationSec: set.durationSec } : {}),
      });
      return acc;
    }, []);
    // Sin historial no hay mejor resultado que precargar: al menos una serie en blanco
    // para poder registrar de inmediato (el usuario puede añadir más con "＋ Serie").
    if (sets.length === 0) {
      sets.push({ weight: 0, reps: 10, done: false, extra: true });
    }
    patchSession(session.id, (draft) => {
      draft.entries.push({
        exerciseId: known.id,
        exerciseName: known.name,
        sets,
      });
    });
    setExerciseName('');
    setPickedExercise(null);
    setSheet(null);
  };

  const openNoteSheet = (kind: 'serie-note' | 'entry-note', entry: number, set?: number) => {
    const current =
      kind === 'serie-note'
        ? session.entries[entry]?.sets[set ?? 0]?.note
        : session.entries[entry]?.note;
    setNoteText(current ?? '');
    setSheet({ kind, entry, ...(set !== undefined ? { set } : {}) } as SheetState);
  };

  const openSessionNote = () => {
    setNoteText(session.note ?? '');
    setSheet({ kind: 'session-note' });
  };

  const saveNote = () => {
    if (!sheet) return;
    const text = noteText.trim();
    if (sheet.kind === 'session-note') {
      patchSession(session.id, (draft) => {
        if (text) draft.note = text;
        else delete draft.note;
      });
    } else if (sheet.kind === 'serie-note') {
      patchSet(sheet.entry, sheet.set, { note: text || undefined });
    } else if (sheet.kind === 'entry-note') {
      patchEntry(sheet.entry, (e) => {
        e.note = text || undefined;
      });
    }
    setSheet(null);
  };

  const finalize = () => {
    const result = finalizeSession(session.id);
    const records = result ? sessionRecords(result.session, s.sessions, profileOf) : [];
    const growth = result?.growth;
    const messages: string[] = [];
    if (records.length > 0) {
      const names = [...new Set(records.map((r) => r.exerciseName))].join(', ');
      messages.push(`🏆 ${plural(records.length, 'récord nuevo', 'récords nuevos')}: ${names}.`);
    }
    if (growth) messages.push(growthText(growth, profileOf, s.settings.unit));
    // Un solo aviso: el segundo taparía al primero.
    if (messages.length > 0) {
      pushNotice(
        messages.join(' '),
        'ok',
        growth
          ? { ms: 12_000, action: { label: 'Deshacer', run: () => undoRoutineGrowth(growth) } }
          : {},
      );
    }
    navigate(`/historial/${session.id}`);
  };

  const requestFinalize = () => (done < total || total === 0 ? setConfirmFinish(true) : finalize());

  const pendingByExercise = session.entries
    .map((entry) => ({ name: entry.exerciseName, pending: entry.sets.filter((set) => !set.done).length }))
    .filter((entry) => entry.pending > 0);
  const finishWarning =
    done === 0
      ? {
          title: 'Ninguna serie marcada',
          message:
            'No has marcado ninguna serie como hecha. Si la finalizas, contará para la racha y el día sugerido, pero no dejará resultados para la próxima vez.',
        }
      : {
          title: 'Series sin marcar',
          message: `${total - done === 1 ? 'Queda' : 'Quedan'} ${plural(total - done, 'serie', 'series')} sin marcar como hecha${
            total - done === 1 ? '' : 's'
          } (${pendingByExercise.map((e) => `${e.name}: ${e.pending}`).join(', ')}). Las que no marques no cuentan como resultado: ni para la próxima sugerencia ni para los récords.`,
        };

  const serieSet =
    sheet?.kind === 'serie' ? session.entries[sheet.entry]?.sets[sheet.set] : undefined;
  const serieMode: SetMode = serieSet ? setModeOf(serieSet) : 'fixed';
  const allModeOptions: { mode: SessionSetMode; label: string }[] = [
    { mode: 'fixed', label: '♯ Pasar a número fijo' },
    { mode: 'timed', label: '⏱ Pasar a cronometrada (s)' },
  ];
  const modeOptions = allModeOptions.filter((o) => o.mode !== serieMode);

  return (
    <>
      <header class="view-head">
        <button class="back-btn" aria-label="Salir (se guarda solo)" onClick={() => navigate('/')}>
          ←
        </button>
        <h1>
          {session.dayName}
          <span class="sub">
            {fmtDate(session.date)}
            {routine ? ` · ${routine.name}` : ' · sin rutina'}
            {session.date !== todayISO() ? ' · reabierta' : ''}
          </span>
        </h1>
        <button
          class="icon-btn"
          aria-label="Cambiar la fecha de la sesión"
          onClick={() => {
            setDateText(session.date);
            setDateOpen(true);
          }}
        >
          📅
        </button>
      </header>

      <div class="session-progress">
        <div class="bar">
          <span style={`width:${total === 0 ? 0 : Math.round((done / total) * 100)}%`} />
        </div>
        <span class="count">
          {done}/{total} series
        </span>
      </div>

      <div class="card session-note-card">
        <div class="btn-row">
          <button class="btn btn-sm" onClick={openSessionNote}>
            ✎ {session.note ? 'Editar nota de la sesión' : 'Añadir nota de la sesión'}
          </button>
          <DeloadToggle session={session} />
        </div>
        {session.note && <div class="session-note-text">{session.note}</div>}
      </div>

      {session.entries.length === 0 && (
        <div class="card">
          <div class="empty" style="padding:16px 8px">
            <span class="empty-ico">➕</span>
            <h3>Sin ejercicios</h3>
            <p>Añade el primero para empezar a registrar series.</p>
          </div>
        </div>
      )}

      {session.entries.map((entry, ei) => {
        const { prevSession, prevEntry, plannedEx, profile, suggestion } = comparisons[ei];
        const entryDone = entry.sets.filter((st) => st.done).length;
        return (
          <article class="exercise-card" key={`${ei}-${entry.exerciseName}`}>
            <div class="exercise-head">
              <div class="ex-names">
                <h3>{entry.exerciseName}</h3>
                <div class="ex-meta">
                  <span>
                    {entryDone}/{entry.sets.length} series
                  </span>
                  {plannedEx?.muscleGroup && <span>· {plannedEx.muscleGroup}</span>}
                  {profile.load !== 'external' && (
                    <span>· {LOAD_LABELS[profile.load].toLowerCase()}</span>
                  )}
                  {profile.unilateral && <span>· por lado</span>}
                  {prevSession && (
                    <span class="prev-hint">Ant. {fmtRelative(prevSession.date)}</span>
                  )}
                </div>
              </div>
              <button
                class="icon-btn"
                aria-label={`Opciones de ${entry.exerciseName}`}
                onClick={() => openNoteSheet('entry-note', ei)}
              >
                ⋮
              </button>
            </div>

            <div class="exercise-progress">
              <span
                style={`width:${
                  entry.sets.length === 0
                    ? 0
                    : Math.round((entryDone / entry.sets.length) * 100)
                }%`}
              />
            </div>

            {entry.note && <div class="exercise-note">✎ {entry.note}</div>}

            <div class="series-list">
              {entry.sets.map((set, si) => {
                // Una serie sin marcar no es un resultado: no cuenta como "Anterior".
                const prevSet = prevEntry?.sets[si];
                const previousSet = prevSet?.done ? prevSet : undefined;
                const suggested = suggestion?.[si];
                return (
                <SeriesRow
                  key={si}
                  index={si}
                  unit={s.settings.unit}
                  profile={profile}
                  performed={set}
                  planned={plannedEx?.plannedSets[si]}
                  previousSet={previousSet}
                  previousDate={previousSet ? prevSession?.date : undefined}
                  suggestion={suggested}
                  onApplySuggestion={
                    suggested
                      ? () =>
                          patchEntry(ei, (entry) => {
                            const target = entry.sets[si];
                            if (!target) return;
                            target.weight = suggested.weight ?? 0;
                            target.reps = suggested.reps;
                            delete target.repsMax;
                            if (suggested.durationSec !== undefined) {
                              target.durationSec = suggested.durationSec;
                            } else {
                              delete target.durationSec;
                            }
                          })
                      : undefined
                  }
                  onPatch={(patch) => patchSet(ei, si, patch)}
                  onMenu={() => setSheet({ kind: 'serie', entry: ei, set: si })}
                />
                );
              })}
            </div>

            <div class="exercise-foot">
              <button class="btn btn-sm" onClick={() => addSet(ei)}>
                ＋ Serie
              </button>
              <button class="btn btn-sm" onClick={() => openNoteSheet('entry-note', ei)}>
                ✎ Nota
              </button>
              <button
                class="btn btn-sm"
                style="margin-left:auto"
                onClick={() => setConfirmDeleteEntry(ei)}
              >
                🗑
              </button>
            </div>
          </article>
        );
      })}

      <button class="btn btn-block" style="margin-top:14px" onClick={() => setSheet({ kind: 'add-exercise' })}>
        ＋ Añadir ejercicio
      </button>

      <p class="autosave">Todo se guarda automáticamente en este dispositivo.</p>

      <RestControls presets={s.settings.restPresets} />

      <div class="session-bar">
        <button class="btn btn-primary btn-lg" onClick={requestFinalize}>
          Finalizar sesión
        </button>
      </div>

      <BottomSheet
        open={sheet?.kind === 'serie'}
        onClose={() => setSheet(null)}
        title={
          sheet?.kind === 'serie'
            ? `Serie ${sheet.set + 1} · ${session.entries[sheet.entry]?.exerciseName}`
            : ''
        }
      >
        {sheet?.kind === 'serie' && (
          <>
            <button class="sheet-action" onClick={() => openNoteSheet('serie-note', sheet.entry, sheet.set)}>
              ✎ {session.entries[sheet.entry]?.sets[sheet.set]?.note ? 'Editar nota' : 'Añadir nota'}
            </button>
            <button
              class="sheet-action"
              disabled={!comparisons[sheet.entry].plannedEx?.plannedSets[sheet.set]}
              onClick={() => {
                copyPlanToSet(sheet.entry, sheet.set);
                setSheet(null);
              }}
            >
              ⤓ Copiar plan a esta serie
            </button>
            {modeOptions.map((o) => (
              <button
                key={o.mode}
                class="sheet-action"
                onClick={() => {
                  applySetMode(sheet.entry, sheet.set, o.mode);
                  setSheet(null);
                }}
              >
                {o.label}
              </button>
            ))}
            <button
              class="sheet-action"
              onClick={() => {
                applySetToAll(sheet.entry, sheet.set);
                setSheet(null);
              }}
            >
              ⧉ Aplicar esta serie a todas
            </button>
            <button
              class="sheet-action is-danger"
              onClick={() => {
                setConfirmDeleteSet({ entry: sheet.entry, set: sheet.set });
                setSheet(null);
              }}
            >
              ✕ Eliminar serie
            </button>
          </>
        )}
      </BottomSheet>

      <BottomSheet
        open={sheet?.kind === 'serie-note' || sheet?.kind === 'entry-note' || sheet?.kind === 'session-note'}
        onClose={() => setSheet(null)}
        title={sheet?.kind === 'session-note' ? 'Nota de la sesión' : 'Nota'}
      >
        <textarea
          class="input"
          placeholder={
            sheet?.kind === 'session-note'
              ? 'Ej.: buena sesión, dormí poco, sensación general…'
              : 'Ej.: hombro molestó, subir peso la próxima…'
          }
          value={noteText}
          onInput={(e) => setNoteText(e.currentTarget.value)}
        />
        <button class="btn btn-primary btn-block" onClick={saveNote}>
          Guardar nota
        </button>
      </BottomSheet>

      <BottomSheet open={sheet?.kind === 'add-exercise'} onClose={() => setSheet(null)} title="Añadir ejercicio">
        <ExercisePicker
          exercises={s.exercises}
          value={exerciseName}
          placeholder="Nombre del ejercicio"
          onName={setExerciseName}
          onPick={(ex) => {
            setExerciseName(ex.name);
            setPickedExercise(ex);
          }}
          onCreate={(n) => {
            setExerciseName(n);
            setPickedExercise(null);
          }}
        />
        <p class="hint">
          Si lo has entrenado en las últimas 8 semanas, saldrá tu mejor resultado (peso y
          reps).
        </p>
        <button class="btn btn-primary btn-block" onClick={addExercise}>
          Añadir
        </button>
      </BottomSheet>

      <BottomSheet open={dateOpen} onClose={() => setDateOpen(false)} title="Fecha de la sesión">
        <label class="field" for="session-date-input">
          <span class="field-label">Fecha de realización</span>
          <input
            id="session-date-input"
            class="input"
            type="date"
            value={dateText}
            onInput={(e) => setDateText(e.currentTarget.value)}
          />
        </label>
        <p class="hint">
          La sesión no mide duración: la fecha es lo único que dice cuándo entrenaste.
        </p>
        <button
          class="btn btn-primary btn-block"
          onClick={() => {
            setSessionDate(session.id, dateText);
            setDateOpen(false);
          }}
        >
          Guardar fecha
        </button>
      </BottomSheet>

      <ConfirmDialog
        open={confirmDeleteEntry !== null}
        title="Quitar ejercicio"
        message={`"${
          confirmDeleteEntry !== null ? session.entries[confirmDeleteEntry]?.exerciseName : ''
        }" y sus series se quitarán de la sesión. ¿Continuar?`}
        confirmLabel="Quitar"
        danger
        onConfirm={() => {
          if (confirmDeleteEntry !== null) {
            const idx = confirmDeleteEntry;
            patchSession(session.id, (draft) => {
              draft.entries.splice(idx, 1);
            });
          }
          setConfirmDeleteEntry(null);
        }}
        onCancel={() => setConfirmDeleteEntry(null)}
      />

      <ConfirmDialog
        open={confirmFinish}
        title={finishWarning.title}
        message={finishWarning.message}
        confirmLabel="Finalizar igualmente"
        cancelLabel="Seguir entrenando"
        onConfirm={() => {
          setConfirmFinish(false);
          finalize();
        }}
        onCancel={() => setConfirmFinish(false)}
      />

      <ConfirmDialog
        open={confirmDeleteSet !== null}
        title="Eliminar serie"
        message="Esta serie y sus valores se perderán."
        confirmLabel="Eliminar"
        danger
        onConfirm={() => {
          if (confirmDeleteSet) removeSet(confirmDeleteSet.entry, confirmDeleteSet.set);
          setConfirmDeleteSet(null);
        }}
        onCancel={() => setConfirmDeleteSet(null)}
      />
    </>
  );
}

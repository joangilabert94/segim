import { useState } from 'preact/hooks';
import type { Session, Unit } from '../models';
import {
  addMonths,
  KIND_LABELS,
  kindsByDay,
  monthGrid,
  monthOf,
  SESSION_KINDS,
  sessionKind,
} from '../services/calendar';
import { fmtDateLong, fmtMonth, plural, todayISO } from '../services/format';
import type { ProfileLookup } from '../services/load';
import { SessionItem } from './SessionItem';

const WEEKDAYS = ['L', 'M', 'X', 'J', 'V', 'S', 'D'];

// Fuera del componente: al volver del detalle de una sesión se sigue en el mismo mes y día.
let remembered: { month: string; day?: string } | undefined;

interface Props {
  sessions: Session[]; // ordenadas por fecha descendente
  profileOf: ProfileLookup;
  unit: Unit;
}

export function SessionCalendar({ sessions, profileOf, unit }: Props) {
  const today = todayISO();
  const [{ month, day }, setPlace] = useState(remembered ?? { month: monthOf(today) });
  const go = (place: { month: string; day?: string }) => {
    remembered = place;
    setPlace(place);
  };

  const completed = sessions.filter((session) => session.status === 'completed');
  const days = kindsByDay(completed);
  const inMonth = completed.filter((session) => monthOf(session.date) === month);
  const trained = new Set(inMonth.map((session) => session.date)).size;
  const months = [monthOf(today), ...completed.map((session) => monthOf(session.date))].sort();
  // El día elegido puede haberse quedado sin sesiones (borradas o cambiadas de fecha).
  const selected = day !== undefined && days.has(day) ? day : undefined;
  const listed = selected ? inMonth.filter((session) => session.date === selected) : inMonth;

  return (
    <>
      <div class="card">
        <div class="weekly-head">
          <button
            class="icon-btn"
            aria-label="Mes anterior"
            disabled={month <= months[0]}
            onClick={() => go({ month: addMonths(month, -1) })}
          >
            ‹
          </button>
          <div class="weekly-title" aria-live="polite">
            <b>{fmtMonth(`${month}-01`)}</b>
            <span>
              {trained === 0 ? 'Sin entrenos' : plural(trained, 'día entrenado', 'días entrenados')}
            </span>
          </div>
          <button
            class="icon-btn"
            aria-label="Mes siguiente"
            disabled={month >= months[months.length - 1]}
            onClick={() => go({ month: addMonths(month, 1) })}
          >
            ›
          </button>
        </div>

        <div class="calendar">
          {WEEKDAYS.map((name) => (
            <span class="calendar-weekday" aria-hidden="true" key={name}>
              {name}
            </span>
          ))}
          {monthGrid(month).map((date, i) => {
            if (!date) return <span key={`gap-${i}`} />;
            const kinds = days.get(date);
            const label = Number(date.slice(8));
            const todayClass = date === today ? ' is-today' : '';
            if (!kinds) {
              return (
                <span class={`calendar-day${todayClass}`} key={date}>
                  {label}
                </span>
              );
            }
            return (
              <button
                key={date}
                class={`calendar-day has-session${todayClass}${date === selected ? ' is-selected' : ''}`}
                aria-pressed={date === selected}
                aria-label={`${fmtDateLong(date)}: ${kinds
                  .map((kind) => KIND_LABELS[kind].toLowerCase())
                  .join(' y ')}`}
                onClick={() => go({ month, ...(date === selected ? {} : { day: date }) })}
              >
                {label}
                <span class="calendar-dots" aria-hidden="true">
                  {kinds.map((kind) => (
                    <i class={`dot dot--${kind}`} key={kind} />
                  ))}
                </span>
              </button>
            );
          })}
        </div>

        <ul class="calendar-legend">
          {SESSION_KINDS.map((kind) => (
            <li key={kind}>
              <i class={`dot dot--${kind}`} aria-hidden="true" />
              {KIND_LABELS[kind]}{' '}
              <b>{inMonth.filter((session) => sessionKind(session) === kind).length}</b>
            </li>
          ))}
        </ul>
      </div>

      {listed.length > 0 && (
        <>
          <div class="month-label">
            {selected ? fmtDateLong(selected) : fmtMonth(`${month}-01`)}
          </div>
          {listed.map((session) => (
            <SessionItem key={session.id} session={session} profileOf={profileOf} unit={unit} />
          ))}
        </>
      )}
    </>
  );
}

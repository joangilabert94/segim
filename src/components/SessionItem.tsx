import type { Session, Unit } from '../models';
import { navigate } from '../router';
import { fmtDate, fmtVolume, fmtWeekday, parseISODate, plural } from '../services/format';
import type { ProfileLookup } from '../services/load';
import { setsCount, volumeOf } from '../services/stats';

/** En su propia línea: dentro del título, un nombre largo las recortaba. */
export function SessionTags({ session }: { session: Session }) {
  if (!session.deload && session.status !== 'in-progress') return null;
  return (
    <div class="list-tags">
      {session.deload && <span class="chip chip--deload">descarga</span>}
      {session.status === 'in-progress' && <span class="chip chip--accent">en curso</span>}
    </div>
  );
}

interface Props {
  session: Session;
  profileOf: ProfileLookup;
  unit: Unit;
}

export function SessionItem({ session, profileOf, unit }: Props) {
  return (
    <button class="list-item" onClick={() => navigate(`/historial/${session.id}`)}>
      <div class="list-date">
        <div class="d">{parseISODate(session.date).getDate()}</div>
        <div class="w">{fmtWeekday(session.date)}</div>
      </div>
      <div class="list-body">
        <div class="title-row">
          <div class="title">{session.dayName}</div>
          {session.note && (
            <span class="tag-note" title={session.note}>
              ✎
            </span>
          )}
        </div>
        <div class="sub">
          {fmtDate(session.date)} · {plural(session.entries.length, 'ejercicio', 'ejercicios')} ·{' '}
          {plural(setsCount(session), 'serie', 'series')}
          {session.status === 'completed' && ` · ${fmtVolume(volumeOf(session, profileOf), unit)}`}
        </div>
        <SessionTags session={session} />
      </div>
      <span class="list-arrow">›</span>
    </button>
  );
}

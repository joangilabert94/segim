import type { Session, Unit } from '../models';
import { navigate } from '../router';
import { fmtDate, fmtVolume, fmtWeekday, parseISODate, plural } from '../services/format';
import type { ProfileLookup } from '../services/load';
import { setsCount, volumeOf } from '../services/stats';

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
        <div class="title">
          {session.dayName}
          {session.note && (
            <span class="tag-note" title={session.note}>
              {' '}✎
            </span>
          )}
          {session.deload && <span class="chip chip--deload chip--inline">descarga</span>}
          {session.status === 'in-progress' && (
            <span class="chip chip--accent chip--inline">en curso</span>
          )}
        </div>
        <div class="sub">
          {fmtDate(session.date)} · {plural(session.entries.length, 'ejercicio', 'ejercicios')} ·{' '}
          {plural(setsCount(session), 'serie', 'series')}
          {session.status === 'completed' && ` · ${fmtVolume(volumeOf(session, profileOf), unit)}`}
        </div>
      </div>
      <span class="list-arrow">›</span>
    </button>
  );
}

import type { Session } from '../models';
import { setSessionDeload } from '../state';

export function DeloadToggle({ session }: { session: Session }) {
  const on = session.deload === true;
  return (
    <button
      class={`btn btn-sm deload-toggle${on ? ' is-on' : ''}`}
      aria-pressed={on}
      onClick={() => setSessionDeload(session.id, !on)}
    >
      <span class="dot dot--deload" aria-hidden="true" />
      {on ? 'Sesión de descarga ✓' : 'Marcar como descarga'}
    </button>
  );
}

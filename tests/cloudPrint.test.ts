import { describe, expect, it } from 'vitest';
import type { Session } from '../src/models';
import { hash64 } from '../src/services/cloud/hash';
import { sessionToRows } from '../src/services/cloud/mappers';
import { printSession } from '../src/services/cloud/merge';

const session: Session = {
  id: 's1',
  date: '2026-12-01',
  dayName: 'Push',
  status: 'completed',
  entries: [{ exerciseName: 'Press', sets: [{ weight: 60, reps: 8, done: true }] }],
};

describe('huella de las sesiones', () => {
  it('sin descarga es la misma que guardaron las versiones que no la conocían', () => {
    const { session: row, entries, sets } = sessionToRows(session, '');
    const { deload: _deload, ...before } = row;
    expect(printSession(session)).toBe(hash64(JSON.stringify({ session: before, entries, sets })));
  });

  it('marcar o quitar la descarga es un cambio que se sube', () => {
    expect(printSession({ ...session, deload: true })).not.toBe(printSession(session));
  });
});

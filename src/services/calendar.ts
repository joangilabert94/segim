import type { Session } from '../models';
import { parseISODate, todayISO } from './format';

/** Tipos de sesión con punto propio en el calendario, en el orden en que se pintan. */
export const SESSION_KINDS = ['load', 'deload'] as const;
export type SessionKind = (typeof SESSION_KINDS)[number];

export const KIND_LABELS: Record<SessionKind, string> = {
  load: 'Carga',
  deload: 'Descarga',
};

export function sessionKind(session: Pick<Session, 'deload'>): SessionKind {
  return session.deload ? 'deload' : 'load';
}

/** Mes (YYYY-MM) de una fecha. */
export const monthOf = (date: string = todayISO()): string => date.slice(0, 7);

export function addMonths(month: string, months: number): string {
  const d = parseISODate(`${month}-01`);
  d.setMonth(d.getMonth() + months);
  return monthOf(todayISO(d));
}

/** Casillas del mes en semanas de lunes a domingo; null son los huecos de antes y después. */
export function monthGrid(month: string): (string | null)[] {
  const first = parseISODate(`${month}-01`);
  const days = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const cells: (string | null)[] = Array((first.getDay() + 6) % 7).fill(null);
  for (let day = 1; day <= days; day++) cells.push(`${month}-${String(day).padStart(2, '0')}`);
  while (cells.length % 7 !== 0) cells.push(null);
  return cells;
}

/** Tipos entrenados cada día. Solo sesiones terminadas: la que está en curso aún no cuenta. */
export function kindsByDay(sessions: Session[]): Map<string, SessionKind[]> {
  const found = new Map<string, Set<SessionKind>>();
  for (const session of sessions) {
    if (session.status !== 'completed') continue;
    const kinds = found.get(session.date) ?? new Set<SessionKind>();
    kinds.add(sessionKind(session));
    found.set(session.date, kinds);
  }
  return new Map(
    [...found].map(([date, kinds]) => [date, SESSION_KINDS.filter((kind) => kinds.has(kind))]),
  );
}

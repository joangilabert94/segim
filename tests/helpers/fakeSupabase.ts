export type Row = Record<string, unknown>;

const CHILDREN: Record<string, [table: string, column: string][]> = {
  routines: [['routine_days', 'routine_id']],
  routine_days: [['routine_exercises', 'day_id']],
  routine_exercises: [['planned_sets', 'routine_exercise_id']],
  sessions: [['session_entries', 'session_id']],
  session_entries: [['performed_sets', 'session_entry_id']],
};

const FOREIGN_KEYS: Record<string, [column: string, parent: string]> = {
  routine_exercises: ['exercise_id', 'exercises'],
  session_entries: ['exercise_id', 'exercises'],
};

const MAX_ROWS = 1000;
// Unos 8 KB de URL: de ahí en adelante el servidor rechaza la petición.
const MAX_IDS_IN_URL = 200;

export interface FakeRequest {
  table: string;
  op: 'select' | 'insert' | 'upsert' | 'delete';
}

export class FakeSupabase {
  tables = new Map<string, Row[]>();
  log: FakeRequest[] = [];
  /** Se espera antes de servir cada petición: aquí se simula la mala cobertura. */
  before: (request: FakeRequest) => Promise<void> | void = () => undefined;
  after: (request: FakeRequest) => Promise<void> | void = () => undefined;
  authResult: { data: { session: unknown }; error: unknown } = {
    data: { session: { user: { id: 'u1', email: 'yo@example.com' } } },
    error: null,
  };
  signOutScopes: (string | undefined)[] = [];
  private nextId = 0;
  private realtime = new Set<() => void>();

  rows(table: string): Row[] {
    let list = this.tables.get(table);
    if (!list) {
      list = [];
      this.tables.set(table, list);
    }
    return list;
  }

  emit(): void {
    this.realtime.forEach((fn) => fn());
  }

  remove(table: string, match: (row: Row) => boolean): void {
    const gone = this.rows(table).filter(match);
    this.tables.set(table, this.rows(table).filter((row) => !match(row)));
    for (const [child, column] of CHILDREN[table] ?? []) {
      const ids = new Set(gone.map((row) => row.id));
      if (ids.size > 0) this.remove(child, (row) => ids.has(row[column]));
    }
  }

  private violates(table: string, row: Row): boolean {
    const fk = FOREIGN_KEYS[table];
    if (!fk) return false;
    const value = row[fk[0]];
    return value != null && !this.rows(fk[1]).some((parent) => parent.id === value);
  }

  private referenced(table: string, row: Row): boolean {
    return Object.entries(FOREIGN_KEYS).some(
      ([child, [column, parent]]) =>
        parent === table && this.rows(child).some((item) => item[column] === row.id),
    );
  }

  client = {
    auth: {
      getSession: async () => this.authResult,
      signOut: async (options?: { scope?: string }) => {
        this.signOutScopes.push(options?.scope);
        this.authResult = { data: { session: null }, error: null };
        return { error: null };
      },
    },
    from: (table: string) => new FakeQuery(this, table),
    channel: () => {
      const callbacks: (() => void)[] = [];
      const channel = {
        on: (_type: string, _filter: unknown, fn: () => void) => {
          callbacks.push(fn);
          return channel;
        },
        subscribe: () => {
          this.realtime.add(callbacks[0]);
          return channel;
        },
      };
      return channel;
    },
    removeChannel: async () => {
      this.realtime.clear();
    },
  };

  run(query: FakeQuery): { data: unknown; error: { message: string } | null; count?: number } {
    const match = (row: Row) => query.filters.every((filter) => filter(row));
    if (query.idsInUrl > MAX_IDS_IN_URL) return { data: null, error: { message: 'URI Too Long' } };
    if (query.op === 'select') {
      const found = structuredClone(this.rows(query.table).filter(match));
      const [from, to] = query.window ?? [0, Infinity];
      const page = found.slice(from, Math.min(to + 1, from + MAX_ROWS));
      return { data: page, error: null, count: found.length };
    }
    if (query.op === 'delete') {
      const referenced = this.rows(query.table).some(
        (row) => match(row) && this.referenced(query.table, row),
      );
      if (referenced) return { data: null, error: { message: 'null value in column "user_id"' } };
      this.remove(query.table, match);
      return { data: null, error: null };
    }
    const incoming = structuredClone(query.payload);
    if (incoming.some((row) => this.violates(query.table, row))) {
      return { data: null, error: { message: 'violates foreign key constraint' } };
    }
    for (const row of incoming) {
      const key = query.table === 'settings' ? 'user_id' : 'id';
      row[key] ??= `srv-${(this.nextId += 1)}`;
      const list = this.rows(query.table);
      const index = list.findIndex((item) => item[key] === row[key]);
      if (index < 0) list.push(row);
      else if (query.op === 'upsert') list[index] = { ...list[index], ...row };
      else return { data: null, error: { message: 'duplicate key' } };
    }
    return { data: incoming, error: null };
  }
}

class FakeQuery {
  op: FakeRequest['op'] = 'select';
  payload: Row[] = [];
  filters: ((row: Row) => boolean)[] = [];
  window: [number, number] | null = null;
  idsInUrl = 0;

  constructor(
    private server: FakeSupabase,
    readonly table: string,
  ) {}

  select(): this {
    return this;
  }
  insert(payload: Row | Row[]): this {
    this.op = 'insert';
    this.payload = Array.isArray(payload) ? payload : [payload];
    return this;
  }
  upsert(payload: Row | Row[]): this {
    this.insert(payload);
    this.op = 'upsert';
    return this;
  }
  delete(): this {
    this.op = 'delete';
    return this;
  }
  eq(column: string, value: unknown): this {
    this.filters.push((row) => row[column] === value);
    return this;
  }
  in(column: string, values: unknown[]): this {
    this.idsInUrl += values.length;
    this.filters.push((row) => values.includes(row[column]));
    return this;
  }
  not(column: string, _operator: string, list: string): this {
    const values = list.slice(1, -1).split(',');
    this.filters.push((row) => !values.includes(String(row[column])));
    return this;
  }
  order(): this {
    return this;
  }
  range(from: number, to: number): this {
    this.window = [from, to];
    return this;
  }
  limit(count: number): this {
    this.window = [0, count - 1];
    return this;
  }

  then<T>(resolve: (value: unknown) => T, reject: (err: unknown) => T): Promise<T> {
    const request = { table: this.table, op: this.op };
    const execute = async () => {
      this.server.log.push(request);
      await this.server.before(request);
      const result = this.server.run(this);
      await this.server.after(request);
      return result;
    };
    return execute()
      .catch((err: unknown) => ({ data: null, error: { message: String((err as Error).message) } }))
      .then(resolve, reject);
  }
}

/**
 * Small in-memory IndexedDB for vault tests: only what the vault uses, with the
 * two real-world traits that matter here. Values are cloned on write, and a
 * write is only durable once its transaction commits.
 */
interface KeyRange { lower: string; upper: string }

type Rows = Map<string, any>;

const isRange = (value: unknown): value is KeyRange => typeof value === 'object' && value !== null && 'lower' in value;

export class MemoryIndexedDb {
  stores = new Map<string, { keyPath: string; rows: Rows }>();
  /** Makes every write transaction fail at commit time, like a full disk. */
  failCommits = false;

  static KeyRange = {
    bound: (lower: string, upper: string): KeyRange => ({ lower, upper }),
  };

  rows(store: string): Rows {
    return this.stores.get(store)?.rows ?? new Map();
  }

  open() {
    const request: any = {};
    const db = {
      objectStoreNames: { contains: (name: string) => this.stores.has(name) },
      createObjectStore: (name: string, options: { keyPath: string }) => {
        this.stores.set(name, { keyPath: options.keyPath, rows: new Map() });
      },
      transaction: (names: string | string[], mode: string) => this.transaction([names].flat(), mode),
      close: () => {},
    };
    request.result = db;
    queueMicrotask(() => {
      request.onupgradeneeded?.();
      request.onsuccess?.();
    });
    return request;
  }

  private transaction(names: string[], mode: string) {
    const transaction: any = { error: null };
    const staged = new Map(names.map(name => [name, new Map(this.rows(name))] as const));

    const respond = (result: unknown) => {
      const request: any = { result };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    };
    const matching = (rows: Rows, query?: string | KeyRange) => [...rows.keys()].sort().filter(key => {
      if (query === undefined) return true;
      return isRange(query) ? key >= query.lower && key <= query.upper : key === query;
    });

    transaction.objectStore = (name: string) => {
      const rows = staged.get(name)!;
      const { keyPath } = this.stores.get(name)!;
      return {
        get: (key: string) => respond(structuredClone(rows.get(key))),
        getAll: (query?: KeyRange) => respond(matching(rows, query).map(key => structuredClone(rows.get(key)))),
        getAllKeys: (query?: KeyRange) => respond(matching(rows, query)),
        put: (value: any) => {
          rows.set(value[keyPath], structuredClone(value));
          return respond(value[keyPath]);
        },
        delete: (query: string | KeyRange) => {
          for (const key of matching(rows, query)) rows.delete(key);
          return respond(undefined);
        },
        openCursor: () => {
          const keys = matching(rows);
          const request: any = {};
          let index = 0;
          const step = () => queueMicrotask(() => {
            request.result = index < keys.length
              ? { value: structuredClone(rows.get(keys[index])), continue: () => { index++; step(); } }
              : null;
            request.onsuccess?.();
          });
          step();
          return request;
        },
      };
    };

    setTimeout(() => {
      if (mode === 'readwrite' && this.failCommits) {
        transaction.error = new Error('QuotaExceededError');
        transaction.onabort?.();
        return;
      }
      if (mode === 'readwrite') {
        for (const [name, rows] of staged) this.stores.get(name)!.rows = rows;
      }
      transaction.oncomplete?.();
    }, 0);
    return transaction;
  }
}

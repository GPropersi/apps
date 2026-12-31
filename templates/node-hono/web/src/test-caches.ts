// An in-memory CacheStorage stand-in for tests (jsdom has none). Keys are the request strings; bodies are kept as text.
export type MemoryCaches = {
  store: CacheStorage;
  entries: Map<string, string>;
  deleted: string[];
  // cache names passed to store.delete / store.open
  droppedCaches: string[];
  openedCaches: string[];
};

export function memoryCaches(): MemoryCaches {
  const entries = new Map<string, string>();
  const deleted: string[] = [];
  const cache = {
    put: async (key: string, res: { text(): Promise<string> }) => {
      entries.set(key, await res.text());
    },
    match: async (key: string) => {
      const text = entries.get(key);
      return text === undefined ? undefined : { json: async () => JSON.parse(text) as unknown };
    },
    delete: async (key: string) => {
      deleted.push(key);
      return entries.delete(key);
    },
  };
  const droppedCaches: string[] = [];
  const openedCaches: string[] = [];
  const store = {
    open: async (name: string) => {
      openedCaches.push(name);
      return cache;
    },
    delete: async (name: string) => {
      droppedCaches.push(name);
      return true;
    },
  } as unknown as CacheStorage;
  return { store, entries, deleted, droppedCaches, openedCaches };
}

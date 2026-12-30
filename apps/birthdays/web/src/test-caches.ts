// An in-memory CacheStorage stand-in for tests (jsdom has none). Keys are the request strings; bodies are kept as text.
export type MemoryCaches = {
  store: CacheStorage;
  entries: Map<string, string>;
  deleted: string[];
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
  const store = { open: async () => cache } as unknown as CacheStorage;
  return { store, entries, deleted };
}

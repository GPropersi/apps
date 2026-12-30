import { TRAIL_CACHE, trailKey } from "./taptrail";

// What the boot write needs: data and small interfaces, the real values are passed from main.tsx.
export interface OpenedEnv {
  caches: CacheStorage | undefined;
  location: { pathname: string; hash: string };
  matchMedia: ((q: string) => { matches: boolean }) | undefined;
  now(): Date;
}

// Part of the tap trail (diagnostic for the iPhone tap investigation): notes the address the app opened at in its own
// cache entry, never the entries the service worker writes. Every failure is swallowed. `location` and `matchMedia`
// are read synchronously, before the first await, so the record is the address routing is about to read; the caller
// never has to wait for it.
export function recordOpened(env: OpenedEnv): Promise<void> {
  let body: string;
  let store: CacheStorage | undefined;
  try {
    let standalone = false;
    if (env.matchMedia !== undefined) {
      standalone = env.matchMedia("(display-mode: standalone)").matches === true;
    }
    body = JSON.stringify({ at: env.now().toISOString(), link: env.location.pathname + env.location.hash, standalone });
    store = env.caches;
  } catch {
    return Promise.resolve();
  }
  if (store === undefined) {
    return Promise.resolve();
  }
  return write(store, body);
}

async function write(store: CacheStorage, body: string): Promise<void> {
  try {
    const cache = await store.open(TRAIL_CACHE);
    await cache.put(trailKey("opened"), new Response(body, { headers: { "Content-Type": "application/json" } }));
  } catch {
    // the trail never affects the app
  }
}

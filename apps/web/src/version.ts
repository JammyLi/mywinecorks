/** Which version is running — screens vs server — ported from MyWines (src/version.js). */
import { useEffect, useState } from 'react';
import { APP_VERSION } from '@mwc/shared';

export interface Build {
  commit: string | null;
  committedAt: string | null;
  dirty: boolean;
  builtAt?: string;
}
export interface ServerVersion {
  version: string;
  build: Build;
  started: string;
}

declare const __MWC_BUILD__: Build | undefined;
export const CLIENT_VERSION = APP_VERSION;
export const CLIENT_BUILD: Build =
  typeof __MWC_BUILD__ !== 'undefined' ? __MWC_BUILD__ : { commit: null, committedAt: null, dirty: false };

/** "1.0.0-beta.2 · 73e09f2" — the version plus the commit, so every pushed step can be told apart. */
export const versionLabel = (v: string, b: Build | null | undefined) =>
  `v${v}${b?.commit ? ` · ${b.commit}${b.dirty ? '+' : ''}` : ''}`;

/** The screens are older (or newer) than the server: a reload is needed. */
export const isStale = (sv: ServerVersion | null) =>
  !!sv &&
  (sv.version !== CLIENT_VERSION ||
    (!!sv.build.commit && !!CLIENT_BUILD.commit && sv.build.commit !== CLIENT_BUILD.commit));

let cache: ServerVersion | null = null;
let pending: Promise<ServerVersion | null> | null = null;
const load = () =>
  (pending ??= fetch('/api/health', { cache: 'no-store' })
    .then((r) => r.json() as Promise<ServerVersion>)
    .then((x) => (cache = x))
    .catch(() => null)
    .finally(() => setTimeout(() => (pending = null), 60_000)));

/** The server's version; asked again every few minutes, so a server update is noticed. */
export function useServerVersion(): ServerVersion | null {
  const [v, setV] = useState(cache);
  useEffect(() => {
    let live = true;
    const get = () => load().then((x) => live && x && setV(x));
    get();
    const iv = setInterval(get, 5 * 60_000);
    return () => {
      live = false;
      clearInterval(iv);
    };
  }, []);
  return v;
}

/** Drop the cached old screens, then reload. */
export async function hardReload() {
  try {
    const regs = (await navigator.serviceWorker?.getRegistrations()) ?? [];
    await Promise.all(regs.map((r) => r.update().catch(() => {})));
    const keys = (await globalThis.caches?.keys()) ?? [];
    await Promise.all(keys.filter((k) => k.startsWith('mwc-')).map((k) => caches.delete(k)));
  } catch {
    /* reload anyway */
  }
  location.reload();
}

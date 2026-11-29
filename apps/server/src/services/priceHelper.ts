/**
 * 查價助手 — the Wine-Searcher price helper, ported from MyWines v0.1.8 (server/m3.js).
 *
 * The user looks prices up in their own browser, signed in to their own Wine-Searcher account:
 * the server only builds the search address, counts lookups (hourly / daily limits, a random wait
 * between wines so the account is not flagged) and saves the price the user confirms.
 * Nothing here fetches or scrapes Wine-Searcher.
 */
import type { DB } from '../db/registry.ts';
import { nowIso } from '../db/registry.ts';
import { ApiError, badRequest } from '../errors.ts';
import { audit, type Actor } from './audit.ts';
import { clean, settings, today } from './inventory.ts';

export interface PriceLookupSettings {
  site: string;
  urlTemplate: string;
  perHour: number;
  perDay: number;
  minWait: number; // seconds
  maxWait: number;
  staleDays: number;
}

/** Wine-Searcher's own country pages, so prices come back in the workspace currency. */
const REGION: Record<string, string> = { TWD: '/1/taiwan', USD: '/1/usa' };
export const defaultTemplate = (currency: string) =>
  `https://www.wine-searcher.com/find/{wine}+{vintage}${REGION[currency] ?? ''}`;

const get = (db: DB, key: string) =>
  (db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value;

export function priceLookupSettings(db: DB): PriceLookupSettings {
  let saved: Partial<PriceLookupSettings> = {};
  try {
    saved = JSON.parse(get(db, 'priceLookup') ?? '{}');
  } catch {
    /* keep defaults */
  }
  // Workspaces moved from MyWines keep their old settings until they are saved here.
  const mw = (k: string) => get(db, `mywines.price.${k}`);
  const num = (v: unknown, d: number) =>
    Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : d;
  const s = settings(db);
  return {
    site: saved.site ?? mw('site') ?? 'Wine-Searcher',
    urlTemplate: saved.urlTemplate ?? mw('url_template') ?? defaultTemplate(s.currency),
    perHour: num(saved.perHour ?? mw('per_hour'), 100),
    perDay: num(saved.perDay ?? mw('per_day'), 300),
    minWait: num(saved.minWait ?? mw('min_wait'), 10),
    maxWait: num(saved.maxWait ?? mw('max_wait'), 20),
    staleDays: s.staleDays,
  };
}

export function savePriceLookupSettings(db: DB, who: Actor, b: Partial<PriceLookupSettings>) {
  const before = priceLookupSettings(db);
  const after = { ...before, ...b };
  after.site = clean(after.site) || 'Wine-Searcher';
  after.urlTemplate = clean(after.urlTemplate) || defaultTemplate(settings(db).currency);
  if (!/^https?:\/\//i.test(after.urlTemplate)) throw badRequest('badUrlTemplate');
  if (after.maxWait < after.minWait) throw badRequest('badWait');
  const changes = Object.fromEntries(
    (Object.keys(after) as (keyof PriceLookupSettings)[])
      .filter((k) => before[k] !== after[k])
      .map((k) => [k, [before[k], after[k]]]),
  );
  if (!Object.keys(changes).length) return after;
  const set = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );
  const { staleDays, ...rest } = after;
  set.run('priceLookup', JSON.stringify(rest));
  set.run('staleDays', String(staleDays));
  audit(db, who, {
    category: 'settings',
    action: 'priceLookupChanged',
    objType: 'settings',
    objId: 'priceLookup',
    changes,
  });
  return after;
}

interface UrlWine {
  winery: string;
  name: string;
  vintage: string;
  volume_ml: number;
  ws_url?: string | null;
}
/** The wine's own Wine-Searcher address if it has one, otherwise the template filled in. */
export function lookupUrl(template: string, w: UrlWine): string {
  if (clean(w.ws_url)) return String(w.ws_url).trim();
  const enc = (v: unknown) => encodeURIComponent(String(v ?? '').trim()).replace(/%20/g, '+');
  const name = String(w.name ?? '').trim();
  const winery = String(w.winery ?? '').trim();
  // {wine}: winery + name, without repeating the winery when the name already has it
  const wine = winery && !name.toLowerCase().includes(winery.toLowerCase()) ? `${winery} ${name}` : name;
  return template
    .replaceAll('{wine}', enc(wine))
    .replaceAll('{name}', enc(name))
    .replaceAll('{winery}', enc(winery))
    .replaceAll('{vintage}', enc(w.vintage))
    .replaceAll('{volume}', enc(w.volume_ml));
}

export function quota(db: DB) {
  const c = priceLookupSettings(db);
  const hour = (
    db
      .prepare('SELECT COUNT(*) n FROM price_lookups WHERE ts >= ?')
      .get(new Date(Date.now() - 3600_000).toISOString()) as { n: number }
  ).n;
  const day = (
    db.prepare('SELECT COUNT(*) n FROM price_lookups WHERE day = ?').get(today(db)) as { n: number }
  ).n;
  const last = db.prepare('SELECT MAX(next_at) t FROM price_lookups').get() as { t: string | null };
  const waitMs = last.t ? Math.max(0, Date.parse(last.t) - Date.now()) : 0;
  return {
    hour,
    day,
    perHour: c.perHour,
    perDay: c.perDay,
    minWait: c.minWait,
    maxWait: c.maxWait,
    waitMs,
  };
}

/** Record a Wine-Searcher page being opened; refuses past the limits or before the wait is over. */
export function openLookup(db: DB, who: Actor, w: UrlWine & { id: number }) {
  const q = quota(db);
  if (q.perDay > 0 && q.day >= q.perDay) throw new ApiError(429, 'lookupDayLimit', q);
  if (q.perHour > 0 && q.hour >= q.perHour) throw new ApiError(429, 'lookupHourLimit', q);
  if (q.waitMs > 0) throw new ApiError(429, 'lookupWait', q);
  const url = lookupUrl(priceLookupSettings(db).urlTemplate, w);
  const wait = q.minWait + Math.random() * Math.max(0, q.maxWait - q.minWait);
  const id = Number(
    db
      .prepare(
        'INSERT INTO price_lookups (wine_id, user_id, url, day, ts, next_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(w.id, who.id, url, today(db), nowIso(), new Date(Date.now() + wait * 1000).toISOString())
      .lastInsertRowid,
  );
  return { lookupId: id, url, quota: quota(db) };
}

export function closeLookup(
  db: DB,
  id: number | null | undefined,
  result: 'saved' | 'skipped',
  url?: string,
) {
  if (!id) return;
  db.prepare('UPDATE price_lookups SET result = ?, url = COALESCE(?, url) WHERE id = ?').run(
    result,
    clean(url) || null,
    id,
  );
}

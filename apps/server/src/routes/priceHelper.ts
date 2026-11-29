/** 查價助手 (price helper) routes — port of MyWines /api/price/*. */
import { z } from 'zod';
import { toMinor } from '@mwc/shared';
import { AUTH, Api, actor, perm } from '../http.ts';
import { ApiError, badRequest } from '../errors.ts';
import { daysAgo, latestDate, latestPrice, perms, settings } from '../services/inventory.ts';
import {
  closeLookup,
  lookupUrl,
  openLookup,
  priceLookupSettings,
  quota,
  savePriceLookupSettings,
} from '../services/priceHelper.ts';
import { buildSearch, type SearchQuery } from '../services/search.ts';
import { addPrice, wineByNo } from '../services/stock.ts';

/** A change of more than this is asked about again (different bottle size, tax included …). */
const BIG_CHANGE = 0.2;

interface QueueRow {
  id: number;
  wineNo: string;
  winery: string;
  name: string;
  vintage: string;
  volumeMl: number;
  typeCode: string | null;
  ws_url: string | null;
  qty: number;
  cases: number;
  price: number | null;
  priceDate: string | null;
  lastSaved: string | null;
}

export function mountPriceHelper(api: Api) {
  api.get('/price-helper/settings', AUTH, (req) => ({
    ...priceLookupSettings(req.ctx.db!),
    currency: settings(req.ctx.db!).currency,
  }));
  api.patch('/price-helper/settings', perm('settings', 'edit'), (req) => {
    const b = z
      .object({
        site: z.string().max(80),
        urlTemplate: z.string().max(500),
        perHour: z.number().int().min(0).max(1000),
        perDay: z.number().int().min(0).max(10000),
        minWait: z.number().int().min(0).max(600),
        maxWait: z.number().int().min(0).max(600),
        staleDays: z.number().int().min(1).max(3650),
      })
      .partial()
      .parse(req.body);
    const db = req.ctx.db!;
    return db.transaction(() => savePriceLookupSettings(db, actor(req), b))();
  });

  api.get('/price-helper/quota', perm('prices', 'edit'), (req) => quota(req.ctx.db!));

  /** The wines to look up: a list, given wine numbers, or (default) every wine whose price is stale. */
  api.get('/price-helper/queue', perm('prices', 'edit'), (req) => {
    const db = req.ctx.db!;
    const p = perms(req);
    const q = z
      .object({ list: z.coerce.number().int().optional(), wineNos: z.string().max(20000).optional() })
      .parse(req.query);
    let ids: number[] | null = null;
    if (q.list)
      ids = (
        db.prepare('SELECT wine_id id FROM list_items WHERE list_id = ? ORDER BY pos, id').all(q.list) as {
          id: number;
        }[]
      ).map((r) => r.id);
    else if (q.wineNos) {
      const one = db.prepare('SELECT id FROM wines WHERE wine_no = ?');
      ids = q.wineNos
        .split(',')
        .map((no) => (one.get(no.trim()) as { id: number } | undefined)?.id)
        .filter((x): x is number => !!x);
    }
    const sq: SearchQuery = ids ? { wineIds: ids.length ? ids : [0] } : { stale: '1' };
    const { from, args } = buildSearch(db, p, sq);
    const rows = db
      .prepare(
        `SELECT w.id, w.wine_no wineNo, w.winery, w.name, w.vintage, w.volume_ml volumeMl, w.type_code typeCode,
           w.ws_url, COUNT(*) qty, COUNT(DISTINCT b.case_id) cases, ${latestPrice} price, ${latestDate} priceDate,
           (SELECT MAX(day) FROM price_lookups pl WHERE pl.wine_id = w.id AND pl.result = 'saved') lastSaved
         ${from} GROUP BY w.id ORDER BY (${latestDate} IS NOT NULL), ${latestDate}, w.winery, w.name LIMIT 2000`,
      )
      .all(args) as QueueRow[];
    if (ids) {
      const pos = new Map(ids.map((id, i) => [id, i]));
      rows.sort((a, b) => (pos.get(a.id) ?? 0) - (pos.get(b.id) ?? 0));
    }
    const s = priceLookupSettings(db);
    const todayStr = daysAgo(db, 0);
    const items = rows.map(({ id: _id, ws_url, lastSaved, cases: _c, ...r }) => ({
      ...r,
      url: lookupUrl(s.urlTemplate, { ...r, volume_ml: r.volumeMl, ws_url }),
      doneToday: lastSaved === todayStr,
    }));
    return {
      currency: settings(db).currency,
      site: s.site,
      urlTemplate: s.urlTemplate,
      staleBefore: daysAgo(db, s.staleDays),
      cases: rows.reduce((n, r) => n + r.cases, 0),
      quota: quota(db),
      items,
    };
  });

  api.post('/price-helper/open', perm('prices', 'edit'), (req) => {
    const { wineNo } = z.object({ wineNo: z.string().max(40) }).parse(req.body);
    const db = req.ctx.db!;
    return db.transaction(() => openLookup(db, actor(req), wineByNo(db, wineNo)))();
  });

  api.post('/price-helper/save', perm('prices', 'edit'), (req) => {
    const b = z
      .object({
        wineNo: z.string().max(40),
        price: z.union([z.string(), z.number()]),
        url: z.string().max(1000).optional().nullable(),
        lookupId: z.number().int().optional().nullable(),
        confirm: z.boolean().optional(),
      })
      .parse(req.body);
    const db = req.ctx.db!;
    const w = wineByNo(db, b.wineNo);
    const cur = settings(db).currency;
    const price = toMinor(String(b.price), cur);
    if (price === null || Number.isNaN(price) || price <= 0) throw badRequest('badPrice');
    const prev = db
      .prepare(
        'SELECT price FROM price_history WHERE wine_id = ? AND voided = 0 ORDER BY effective_date DESC, id DESC LIMIT 1',
      )
      .get(w.id) as { price: number } | undefined;
    const change = prev ? (price - prev.price) / prev.price : null;
    if (change !== null && Math.abs(change) > BIG_CHANGE && !b.confirm)
      throw new ApiError(409, 'bigPriceChange', { changePct: Math.round(change * 1000) / 10 });
    return db.transaction(() => {
      const r = addPrice(
        db,
        perms(req),
        w,
        { price: String(b.price), source: priceLookupSettings(db).site, url: b.url ?? undefined },
        actor(req),
      );
      closeLookup(db, b.lookupId, 'saved', b.url ?? undefined);
      return r;
    })();
  });

  api.post('/price-helper/skip', perm('prices', 'edit'), (req) => {
    const { lookupId } = z.object({ lookupId: z.number().int().optional().nullable() }).parse(req.body);
    closeLookup(req.ctx.db!, lookupId, 'skipped');
    return { ok: true };
  });
}

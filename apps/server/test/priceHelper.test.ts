import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lookupUrl } from '../src/services/priceHelper.ts';
import { makeServer, setupAndLogin, userWithRole, type Server } from './helpers.ts';

type Agent = Awaited<ReturnType<typeof setupAndLogin>>;
let s: Server;
let owner: Agent;
let wineNo: string;

const roleId = async (template: string) =>
  ((await owner.get('/api/roles')).body as { id: number; template: string }[]).find(
    (r) => r.template === template,
  )!.id;

beforeEach(async () => {
  s = makeServer();
  owner = await setupAndLogin(s, s.ownerToken, 'owner@example.com');
  const cellar = (await owner.post('/api/cellars').send({ name: 'Neihu' })).body.id;
  const locker = (await owner.post('/api/lockers').send({ cellarId: cellar, code: 'A1' })).body.id;
  const rack = (await owner.post('/api/racks').send({ lockerId: locker, code: 'Top' })).body.id;
  const w = await owner
    .post('/api/wines')
    .send({
      wine: { winery: 'Krug', name: 'Grande Cuvée', vintage: 'NV', typeCode: 'CP' },
      stock: { qty: 2, dest: { mode: 'loose', rackId: rack } },
    })
    .expect(200);
  wineNo = w.body.wineNo;
  await owner.post(`/api/wines/${wineNo}/prices`).send({ price: '8000', date: '2020-01-01' }).expect(200);
});
afterEach(() => s.cleanup());

describe('查價助手 (price helper)', () => {
  it('builds the Wine-Searcher address from the wine', () => {
    const t = 'https://www.wine-searcher.com/find/{wine}+{vintage}/1/taiwan';
    expect(lookupUrl(t, { winery: 'Krug', name: 'Grande Cuvée', vintage: 'NV', volume_ml: 750 })).toBe(
      'https://www.wine-searcher.com/find/Krug+Grande+Cuv%C3%A9e+NV/1/taiwan',
    );
    // the winery is not repeated when the name already has it
    expect(
      lookupUrl(t, { winery: 'Krug', name: 'Krug Clos du Mesnil', vintage: '2008', volume_ml: 750 }),
    ).toBe('https://www.wine-searcher.com/find/Krug+Clos+du+Mesnil+2008/1/taiwan');
    // a wine's own Wine-Searcher address wins
    expect(
      lookupUrl(t, {
        winery: 'X',
        name: 'Y',
        vintage: '2010',
        volume_ml: 750,
        ws_url: 'https://ws.example/y',
      }),
    ).toBe('https://ws.example/y');
  });

  it('opens, waits between wines, saves with source and address, asks again on a big change', async () => {
    const q = (await owner.get('/api/price-helper/queue').expect(200)).body;
    expect(q.items.map((i: { wineNo: string }) => i.wineNo)).toEqual([wineNo]);
    expect(q.items[0].url).toContain('Krug+Grande');
    expect(q.quota.day).toBe(0);

    const o = (await owner.post('/api/price-helper/open').send({ wineNo }).expect(200)).body;
    expect(o.url).toBe(q.items[0].url);
    // the random wait (10–20 s by default) is enforced by the server too
    const again = await owner.post('/api/price-helper/open').send({ wineNo }).expect(429);
    expect(again.body.error).toBe('lookupWait');

    const big = await owner
      .post('/api/price-helper/save')
      .send({ wineNo, price: '12000', url: 'https://www.wine-searcher.com/x', lookupId: o.lookupId })
      .expect(409);
    expect(big.body.error).toBe('bigPriceChange');
    await owner
      .post('/api/price-helper/save')
      .send({
        wineNo,
        price: '12000',
        url: 'https://www.wine-searcher.com/x',
        lookupId: o.lookupId,
        confirm: true,
      })
      .expect(200);
    const row = s.db.prepare('SELECT source, url FROM price_history ORDER BY id DESC LIMIT 1').get() as {
      source: string;
      url: string;
    };
    expect(row).toEqual({ source: 'Wine-Searcher', url: 'https://www.wine-searcher.com/x' });
    expect(
      (s.db.prepare('SELECT result FROM price_lookups WHERE id = ?').get(o.lookupId) as { result: string })
        .result,
    ).toBe('saved');
    // the price is fresh now, so the wine leaves the stale queue
    expect((await owner.get('/api/price-helper/queue').expect(200)).body.items).toHaveLength(0);
    // …but a list or chosen wines can still be looked up
    const chosen = (await owner.get(`/api/price-helper/queue?wineNos=${wineNo}`).expect(200)).body;
    expect(chosen.items[0].doneToday).toBe(true);
  });

  it('keeps to the hourly limit; settings are checked and logged', async () => {
    await owner
      .patch('/api/price-helper/settings')
      .send({ urlTemplate: 'wine-searcher.com/{wine}' })
      .expect(400);
    await owner
      .patch('/api/price-helper/settings')
      .send({ perHour: 1, minWait: 0, maxWait: 0, staleDays: 60 })
      .expect(200);
    expect((await owner.get('/api/price-helper/settings')).body).toMatchObject({ perHour: 1, staleDays: 60 });
    expect(s.db.prepare("SELECT 1 FROM audit_log WHERE action = 'priceLookupChanged'").get()).toBeTruthy();
    await owner.post('/api/price-helper/open').send({ wineNo }).expect(200);
    const r = await owner.post('/api/price-helper/open').send({ wineNo }).expect(429);
    expect(r.body.error).toBe('lookupHourLimit');
  });

  it('is denied without the price permission; settings need the settings permission', async () => {
    const viewer = await userWithRole(s, owner, await roleId('viewer'), 'viewer@example.com');
    await viewer.get('/api/price-helper/queue').expect(403);
    await viewer.post('/api/price-helper/open').send({ wineNo }).expect(403);
    await viewer.post('/api/price-helper/save').send({ wineNo, price: '1' }).expect(403);
    await viewer.patch('/api/price-helper/settings').send({ perHour: 5 }).expect(403);
  });
});

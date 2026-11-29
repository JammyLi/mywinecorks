/** 評分 per bottle and 採購單號 on purchases (SPEC decision 31). */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeServer, setupAndLogin, userWithRole, type Server } from './helpers.ts';

type Agent = Awaited<ReturnType<typeof setupAndLogin>>;
let s: Server;
let owner: Agent;
let rack: number;
beforeEach(async () => {
  s = makeServer();
  owner = await setupAndLogin(s, s.ownerToken, 'owner@example.com');
  const cellar = (await owner.post('/api/cellars').send({ name: 'Neihu' })).body.id;
  const locker = (await owner.post('/api/lockers').send({ cellarId: cellar, code: 'A1' })).body.id;
  rack = (await owner.post('/api/racks').send({ lockerId: locker, code: 'Top' })).body.id;
  await owner
    .post('/api/wines')
    .send({
      wine: { winery: 'Krug', name: 'Grande Cuvée', vintage: 'NV', typeCode: 'CP' },
      stock: {
        qty: 3,
        dest: { mode: 'loose', rackId: rack },
        unitCost: '2000',
        poNo: 'PO-2026-018',
        invoiceNo: 'INV-77',
        rating: 'RP 96',
      },
    })
    .expect(200);
});
afterEach(() => s.cleanup());
const roleId = async (template: string) =>
  ((await owner.get('/api/roles')).body as { id: number; template: string }[]).find(
    (r) => r.template === template,
  )!.id;

describe('bottle rating and PO number', () => {
  it('stock-in records both; the bottle and wine pages show them; PO# only with cost', async () => {
    const b = (await owner.get('/api/bottles/B-0000001').expect(200)).body;
    expect(b).toMatchObject({ rating: 'RP 96', poNo: 'PO-2026-018', invoiceNo: 'INV-77' });
    const w = (await owner.get('/api/wines/W-000001')).body;
    expect(w.locations[0]).toMatchObject({ poNo: 'PO-2026-018', ratings: 'RP 96' });
    expect(w.bottles[0].rating).toBe('RP 96');

    const emp = await userWithRole(s, owner, await roleId('employee'), 'emp@example.com');
    const eb = (await emp.get('/api/bottles/B-0000001').expect(200)).body;
    expect(eb.rating).toBe('RP 96');
    expect(eb.poNo).toBeUndefined();
    expect(eb.invoiceNo).toBeUndefined();
    expect(JSON.stringify((await emp.get('/api/wines/W-000001')).body)).not.toContain('PO-2026-018');

    // Search by PO#: only roles that see cost find it.
    expect((await owner.get('/api/search?q=PO-2026-018')).body.rows).toHaveLength(1);
    expect((await emp.get('/api/search?q=PO-2026-018')).body.rows).toHaveLength(0);
    expect((await emp.get('/api/search?q=RP%2096')).body.rows).toHaveLength(1);
  });

  it('rating is edited per bottle and logged; shown with the bottles of an order', async () => {
    await owner.patch('/api/bottles/B-0000002').send({ rating: 'WS 95' }).expect(200);
    expect((await owner.get('/api/bottles/B-0000002')).body.rating).toBe('WS 95');
    expect(
      (
        s.db.prepare("SELECT changes FROM audit_log WHERE action = 'bottleUpdated'").get() as {
          changes: string;
        }
      ).changes,
    ).toContain('WS 95');
    const cust = (await owner.post('/api/customers').send({ name: 'Chen' })).body.id;
    const no = (await owner.post('/api/orders').send({ customerId: cust })).body.orderNo;
    await owner
      .patch('/api/orders/' + no)
      .send({ lines: [{ wineNo: 'W-000001', qty: 3, unitPrice: 3000 }] })
      .expect(200);
    await owner.post(`/api/orders/${no}/confirm`).expect(200);
    const held = (await owner.get('/api/orders/' + no)).body.lines[0].held as { rating: string }[];
    expect(new Set(held.map((h) => h.rating))).toEqual(new Set(['RP 96', 'WS 95']));
  });

  it('export has rating and PO columns', async () => {
    const cols = (await owner.get('/api/export/columns')).body.map((c: { key: string }) => c.key);
    expect(cols).toEqual(expect.arrayContaining(['ratings', 'poNos']));
  });
});

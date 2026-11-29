/** Customer storage 寄放 (SPEC §24). */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newKeyPair, signLicense } from '@mwc/license';
import { addMonths, computeCharge, lastPeriod, monthsIn } from '../src/services/custody.ts';
import { makeServer, setupAndLogin, userWithRole, type Server } from './helpers.ts';

type Agent = Awaited<ReturnType<typeof setupAndLogin>>;
let s: Server;
let owner: Agent;
let rack: number;
let custId: number;
const n = (sql: string, ...a: unknown[]) => (s.db.prepare(sql).get(...a) as { n: number }).n;
const roleId = async (template: string) =>
  ((await owner.get('/api/roles')).body as { id: number; template: string }[]).find(
    (r) => r.template === template,
  )!.id;

const signing = newKeyPair();
beforeEach(async () => {
  s = makeServer('selfhost', { LICENSE_PUBLIC_KEY: signing.publicKey });
  s.licensing.fetcher = async () => new Response('{}', { status: 502 });
  owner = await setupAndLogin(s, s.ownerToken, 'owner@example.com');
  const key = signLicense(
    {
      v: 1,
      lid: 'L-' + Math.random().toString(36).slice(2, 10).toUpperCase(),
      cid: '1',
      client: 'Lee Cellar',
      kind: 'selfhost',
      plan: 'Merchant',
      modules: ['inventory', 'storage'],
      limits: { bottles: null, ordersPerMonth: null, users: null },
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 300 * 86400_000).toISOString(),
      graceDays: 14,
      installId: s.licensing.identity().installId,
      serial: 1,
    },
    signing.privateKey,
  );
  await owner.post('/api/license/activate').send({ key }).expect(200);
  const cellar = (await owner.post('/api/cellars').send({ name: 'Neihu' })).body.id;
  const locker = (await owner.post('/api/lockers').send({ cellarId: cellar, code: 'A1' })).body.id;
  rack = (await owner.post('/api/racks').send({ lockerId: locker, code: 'Top' })).body.id;
  await owner.post('/api/wines').send({
    wine: { winery: 'Krug', name: 'Grande Cuvée', vintage: 'NV', typeCode: 'CP' },
    stock: { qty: 6, dest: { mode: 'loose', rackId: rack }, unitCost: '2000' },
  });
  await owner.post('/api/wines/W-000001/prices').send({ price: '2800' }).expect(200);
  // A wine the shop does not sell — only the customer's bottles will exist.
  await owner
    .post('/api/wines')
    .send({ wine: { winery: 'Rousseau', name: 'Chambertin', vintage: '2010', typeCode: 'R' } })
    .expect(200);
  custId = (await owner.post('/api/customers').send({ name: '陳先生' }).expect(200)).body.id;
});
afterEach(() => s.cleanup());

const intake = (date = '2026-01-01', qty = 3, extra: Record<string, unknown> = {}) =>
  owner.post('/api/custody/intake').send({
    customerNo: 'C-0001',
    date,
    items: [
      {
        wineNo: 'W-000002',
        qty,
        dest: { mode: 'newcase', rackId: rack },
        condition: 'Top shoulder',
        declaredValue: 30000,
        ...extra,
      },
    ],
  });

describe('custody — ownership and stock', () => {
  it('brought-in bottles belong to the customer and are never the shop stock', async () => {
    const before = (await owner.get('/api/dashboard')).body;
    const r = await intake().expect(200);
    expect(r.body.docNo).toBe('SI-00001');
    expect(r.body.items[0].bottleNos).toHaveLength(3);
    expect(
      n("SELECT COUNT(*) n FROM bottles WHERE status = 'stored' AND owner_customer_id = ?", custId),
    ).toBe(3);
    // Dashboard value, bottles and cost are unchanged.
    const after = (await owner.get('/api/dashboard')).body;
    expect(after.bottles).toBe(before.bottles);
    expect(after.value).toBe(before.value);
    expect(after).toMatchObject({ storedBottles: 3, storedCustomers: 1 });
    // Customer page lists them with location and since-date.
    const c = (await owner.get('/api/custody/customers/C-0001').expect(200)).body;
    expect(c.stored).toHaveLength(1);
    expect(c.stored[0]).toMatchObject({
      wineNo: 'W-000002',
      qty: 3,
      since: '2026-01-01',
      declaredValue: 90000,
    });
    expect(c.stored[0].bottles[0].location).toContain('A1');
    // They can be moved and appear in the locker stocktake, but not stocked out.
    const no = r.body.items[0].bottleNos[0];
    await owner
      .post('/api/move')
      .send({ what: 'bottles', bottleNos: [no], dest: { mode: 'loose', rackId: rack } })
      .expect(200);
    const so = await owner.post('/api/stockout').send({ bottleNos: [no], reason: 'gift' });
    expect(JSON.stringify(so.body)).toContain('bottleStored');
    expect(n("SELECT COUNT(*) n FROM bottles WHERE bottle_no = ? AND status = 'stored'", no)).toBe(1);
    // Receipt
    const d = (await owner.get('/api/custody/docs/SI-00001').expect(200)).body;
    expect(d).toMatchObject({ kind: 'intake', source: 'brought', customer: { customerNo: 'C-0001' } });
    expect(d.bottles).toHaveLength(3);
  });

  it('an order with delivery "storage" sells the bottles and keeps them here for the customer', async () => {
    const no = (await owner.post('/api/orders').send({ customerId: custId }).expect(200)).body.orderNo;
    await owner
      .patch('/api/orders/' + no)
      .send({ delivery: 'storage', lines: [{ wineNo: 'W-000001', qty: 2, unitPrice: 3000 }] })
      .expect(200);
    await owner.post(`/api/orders/${no}/confirm`).expect(200);
    await owner.post(`/api/orders/${no}/ship`).send({ bottleNos: [], useHeld: true }).expect(200);
    expect(
      n("SELECT COUNT(*) n FROM bottles WHERE status = 'stored' AND owner_customer_id = ?", custId),
    ).toBe(2);
    expect(n("SELECT COUNT(*) n FROM bottles WHERE status = 'in_stock'")).toBe(4);
    expect(n("SELECT COUNT(*) n FROM order_bottles WHERE state = 'shipped'")).toBe(2); // the sale counts
    const docs = (await owner.get('/api/custody/customers/C-0001')).body.docs;
    expect(docs[0]).toMatchObject({ kind: 'intake', source: 'order', orderNo: no, bottles: 2 });
    expect(n("SELECT COUNT(*) n FROM storage_stays WHERE origin = 'bought'")).toBe(2);
  });

  it('release by quantity or scan; only this customer’s stored bottles', async () => {
    const nos = (await intake()).body.items[0].bottleNos as string[];
    await owner.post('/api/customers').send({ name: 'Other' }).expect(200);
    let r = await owner
      .post('/api/custody/release')
      .send({ customerNo: 'C-0002', kind: 'pickup', bottleNos: [nos[0]] });
    expect(r.body.error).toBe('bottleNotStoredFor');
    r = await owner
      .post('/api/custody/release')
      .send({ customerNo: 'C-0001', kind: 'pickup', items: [{ wineNo: 'W-000002', qty: 5 }] });
    expect(r.body.error).toBe('notEnoughStored');
    r = await owner
      .post('/api/custody/release')
      .send({
        customerNo: 'C-0001',
        kind: 'pickup',
        items: [{ wineNo: 'W-000002', qty: 2 }],
        date: '2026-03-01',
      })
      .expect(200);
    expect(r.body).toMatchObject({ docNo: 'SR-00001', bottles: 2 });
    expect(n("SELECT COUNT(*) n FROM bottles WHERE status = 'released'")).toBe(2);
    expect(n("SELECT COUNT(*) n FROM storage_stays WHERE out_at = '2026-03-01'")).toBe(2);
    // Releasing the same bottle twice fails.
    r = await owner
      .post('/api/custody/release')
      .send({ customerNo: 'C-0001', kind: 'pickup', bottleNos: [nos[0]] });
    expect(r.status).toBe(400);
  });

  it('buy-back returns bottles to the shop stock with a cost', async () => {
    await intake();
    const r = await owner
      .post('/api/custody/release')
      .send({
        customerNo: 'C-0001',
        kind: 'buyback',
        items: [{ wineNo: 'W-000002', qty: 1 }],
        unitCost: 25000,
      })
      .expect(200);
    expect(r.body.bottles).toBe(1);
    expect(
      n(
        "SELECT COUNT(*) n FROM bottles WHERE status = 'in_stock' AND owner_customer_id IS NULL AND wine_id = 2",
      ),
    ).toBe(1);
    expect(n('SELECT COUNT(*) n FROM lots WHERE wine_id = 2 AND base_unit_cost = 25000')).toBe(1);
  });
});

describe('custody — charges', () => {
  it('date helpers', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2026-11-15', 12)).toBe('2027-11-15');
    expect(monthsIn('2026-01-01', '2026-03-31')).toBe(3);
    expect(monthsIn('2026-01-01', '2026-01-15')).toBe(0.5);
    expect(lastPeriod('monthly', '2026-11-29')).toEqual({ start: '2026-10-01', end: '2026-10-31' });
    expect(lastPeriod('quarterly', '2026-11-29')).toEqual({ start: '2026-07-01', end: '2026-09-30' });
    expect(lastPeriod('yearly', '2026-11-29')).toEqual({ start: '2025-01-01', end: '2025-12-31' });
  });

  it('per bottle, per case, slot and flat; free period; release stops the charge', async () => {
    await intake('2026-01-01', 3);
    const ch = () => computeCharge(s.db, custId, '2026-01-01', '2026-01-31');
    // Default plan: none.
    expect(ch()).toMatchObject({ basis: 'none', amount: 0 });
    await owner
      .patch('/api/custody/customers/C-0001/plan')
      .send({ plan: { basis: 'bottle', rate: 30 } })
      .expect(200);
    expect(ch()).toMatchObject({ basis: 'bottle', quantity: 93, amount: 93 }); // 3 × 31 days × 30/30
    await owner
      .patch('/api/custody/customers/C-0001/plan')
      .send({ plan: { basis: 'case', rate: 300 } })
      .expect(200);
    expect(ch()).toMatchObject({ quantity: 31, amount: 310 }); // ⌈3/12⌉ = 1 case × 31 days
    await owner
      .patch('/api/custody/customers/C-0001/plan')
      .send({ plan: { basis: 'slot', rate: 500, slots: 2 } })
      .expect(200);
    expect(ch()).toMatchObject({ quantity: 2, amount: 1000 });
    await owner
      .patch('/api/custody/customers/C-0001/plan')
      .send({ plan: { basis: 'flat', rate: 800 } })
      .expect(200);
    expect(ch()).toMatchObject({ quantity: 1, amount: 800 });
    // Release one bottle on 11 Jan → charged 1–10 Jan only for that bottle.
    await owner
      .patch('/api/custody/customers/C-0001/plan')
      .send({ plan: { basis: 'bottle', rate: 30 } })
      .expect(200);
    await owner
      .post('/api/custody/release')
      .send({
        customerNo: 'C-0001',
        kind: 'pickup',
        items: [{ wineNo: 'W-000002', qty: 1 }],
        date: '2026-01-11',
      })
      .expect(200);
    expect(ch().quantity).toBe(31 * 2 + 10);
    // Back to the default plan.
    await owner.patch('/api/custody/customers/C-0001/plan').send({ plan: null }).expect(200);
    expect(ch().basis).toBe('none');
  });

  it('free period from the plan applies to new intakes', async () => {
    await owner
      .patch('/api/custody/plan')
      .send({ basis: 'bottle', rate: 30, freeMonthsBrought: 2 })
      .expect(200);
    await intake('2026-01-01', 1);
    expect(computeCharge(s.db, custId, '2026-01-01', '2026-02-28').amount).toBe(0);
    expect(computeCharge(s.db, custId, '2026-03-01', '2026-03-31').quantity).toBe(31);
  });

  it('statements: once per period, paid / void with a reason, unpaid can block pick-up', async () => {
    await owner.patch('/api/custody/plan').send({ basis: 'bottle', rate: 30 }).expect(200);
    await intake('2026-01-01', 3);
    let r = await owner
      .post('/api/custody/statements')
      .send({ start: '2026-01-01', end: '2026-01-31', dryRun: true })
      .expect(200);
    expect(r.body[0]).toMatchObject({ customerNo: 'C-0001', amount: 93, statementNo: null });
    expect(n('SELECT COUNT(*) n FROM storage_statements')).toBe(0);
    r = await owner
      .post('/api/custody/statements')
      .send({ start: '2026-01-01', end: '2026-01-31' })
      .expect(200);
    expect(r.body[0].statementNo).toBe('ST-00001');
    r = await owner
      .post('/api/custody/statements')
      .send({ start: '2026-01-01', end: '2026-01-31' })
      .expect(200);
    expect(r.body[0]).toMatchObject({ statementNo: 'ST-00001', skipped: 'exists' });

    await owner.patch('/api/custody/settings').send({ blockUnpaid: true }).expect(200);
    r = await owner
      .post('/api/custody/release')
      .send({ customerNo: 'C-0001', kind: 'pickup', items: [{ wineNo: 'W-000002', qty: 1 }] });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('custodyUnpaid');
    await owner
      .post('/api/custody/release')
      .send({ customerNo: 'C-0001', kind: 'pickup', items: [{ wineNo: 'W-000002', qty: 1 }], override: true })
      .expect(200);

    await owner.post('/api/custody/statements/ST-00001/status').send({ status: 'void' }).expect(400);
    await owner
      .post('/api/custody/statements/ST-00001/status')
      .send({ status: 'paid', note: 'Bank transfer' })
      .expect(200);
    expect((await owner.get('/api/custody/statements?status=paid')).body).toHaveLength(1);
    await owner
      .post('/api/custody/statements/ST-00001/status')
      .send({ status: 'void', note: 'Wrong rate' })
      .expect(200);
    // A void statement no longer blocks a new one for the same period.
    r = await owner
      .post('/api/custody/statements')
      .send({ start: '2026-01-01', end: '2026-01-31' })
      .expect(200);
    expect(r.body[0].statementNo).toBe('ST-00002');
    expect(n("SELECT COUNT(*) n FROM audit_log WHERE action LIKE 'custody%'")).toBeGreaterThan(5);
  });
});

describe('custody — import', () => {
  it('a 寄放 tab imports stored bottles for its customers (name from 客人, or from 備註1 "… 寄放")', async () => {
    const { default: ExcelJS } = await import('exceljs');
    const wb = new ExcelJS.Workbook();
    const t = wb.addWorksheet('寄放');
    t.addRow(['客人', '酒窖', '位置', '註', '酒莊', '品名', '年份', '種類', '瓶數', '容量', '備註1']);
    t.addRow([
      '',
      '善藏C5',
      'I4',
      '115/05/14入倉',
      'Torre de Ona',
      'Reserva Rioja',
      2007,
      'R',
      6,
      '750ml',
      '2007 華安扶輪社 寄放',
    ]);
    t.addRow([
      '陳先生',
      '善藏B7',
      'M1',
      '115/05/26入倉',
      'Leroy',
      'Bourgogne Rouge',
      2007,
      'R',
      2,
      '750ml',
      '',
    ]);
    const pv = await owner
      .post('/api/import/inventory/preview')
      .set('Content-Type', 'application/octet-stream')
      .set('x-filename', 'storage.xlsx')
      .send(Buffer.from(await wb.xlsx.writeBuffer()))
      .expect(200);
    expect(pv.body.summary).toMatchObject({ custodyBottles: 8, custodyCustomers: 2 });
    const issue = (code: string) => pv.body.issues.find((i: { code: string }) => i.code === code)?.details;
    expect(issue('custodyNewCustomer')).toEqual(['華安扶輪社']);
    expect(issue('custodyCustomer')).toEqual(['陳先生']);
    await owner.post('/api/import/inventory/commit').send({ previewId: pv.body.previewId }).expect(200);
    expect(n("SELECT COUNT(*) n FROM bottles WHERE status = 'stored'")).toBe(8);
    expect(n("SELECT COUNT(*) n FROM bottles WHERE status = 'in_stock' AND wine_id > 2")).toBe(0);
    const c = (await owner.get('/api/custody').expect(200)).body.customers;
    expect(
      c.map((x: { name: string; bottles: number; since: string }) => [x.name, x.bottles, x.since]),
    ).toEqual([
      ['華安扶輪社', 6, '2026-05-14'],
      ['陳先生', 2, '2026-05-26'],
    ]);
  });
});

describe('custody — permissions and plan', () => {
  it('employee can intake/release but not see charges; viewer only looks', async () => {
    await intake();
    const emp = await userWithRole(s, owner, await roleId('employee'), 'emp@example.com');
    const c = (await emp.get('/api/custody/customers/C-0001').expect(200)).body;
    expect(c.plan).toBeUndefined();
    expect(c.statements).toBeUndefined();
    await emp.get('/api/custody/statements').expect(403);
    await emp.patch('/api/custody/plan').send({ basis: 'bottle', rate: 1 }).expect(403);
    await emp
      .post('/api/custody/release')
      .send({ customerNo: 'C-0001', kind: 'pickup', items: [{ wineNo: 'W-000002', qty: 1 }] })
      .expect(200);
    const viewer = await userWithRole(s, owner, await roleId('viewer'), 'view@example.com');
    await viewer.get('/api/custody').expect(200);
    await viewer
      .post('/api/custody/release')
      .send({ customerNo: 'C-0001', kind: 'pickup', items: [{ wineNo: 'W-000002', qty: 1 }] })
      .expect(403);
  });

  it('a self-hosted server without the Storage module refuses 寄放', async () => {
    const t = makeServer('selfhost');
    try {
      const o = await setupAndLogin(t, t.ownerToken, 'owner@example.com');
      expect((await o.get('/api/custody/status')).body.inPlan).toBe(false);
      const r = await o.get('/api/custody');
      expect(r.status).toBe(403);
      expect(r.body.error).toBe('storageNotInPlan');
    } finally {
      t.cleanup();
    }
  });
});

/** Customer storage 寄放 (SPEC §24) — "custody" in code. */
import type { Request } from 'express';
import { z } from 'zod';
import { ApiError, badRequest } from '../errors.ts';
import { AUTH, Api, actor, perm } from '../http.ts';
import { audit } from '../services/audit.ts';
import {
  BASES,
  computeCharge,
  createStatements,
  custodySettings,
  customerByNo,
  defaultPlan,
  docDetail,
  docsFor,
  intakeBrought,
  lastPeriod,
  overview,
  planFor,
  releaseBottles,
  saveCustodySettings,
  savePlan,
  setStatementStatus,
  statements,
  storedFor,
  unpaidTotal,
} from '../services/custody.ts';
import { perms, settings, today } from '../services/inventory.ts';
import { DestSchema } from './inventory.ts';

const Day = z.string().regex(/^\d{4}-\d\d-\d\d$/);
const Money = z.number().int().min(0);

/** The Storage module must be in the license (cloud: always). */
export function needCustody(req: Request) {
  if (req.ctx.licensing && !req.ctx.licensing.hasModule('storage'))
    throw new ApiError(403, 'storageNotInPlan');
}
const charges = (req: Request) => !!perms(req).functions.storage?.includes('charges');

const PlanBody = z.object({
  basis: z.enum(BASES as [string, ...string[]]),
  rate: Money,
  slots: z.number().int().min(0).max(1000).optional(),
  freeMonthsBought: z.number().int().min(0).max(120).optional(),
  freeMonthsBrought: z.number().int().min(0).max(120).optional(),
  billing: z.enum(['monthly', 'quarterly', 'yearly']).optional(),
  note: z.string().max(500).nullable().optional(),
});

export function mountCustody(api: Api) {
  api.get('/custody/status', AUTH, (req) => ({
    inPlan: !req.ctx.licensing || req.ctx.licensing.hasModule('storage'),
    settings: custodySettings(req.ctx.db!),
  }));

  api.get('/custody', perm('storage', 'view'), (req) => {
    needCustody(req);
    const db = req.ctx.db!;
    const reqs = db
      .prepare(
        `SELECT r.id, r.kind, r.items, r.address, r.wanted_date wantedDate, r.note, r.status, r.created_at createdAt,
                c.customer_no customerNo, c.name FROM storage_requests r JOIN customers c ON c.id = r.customer_id
         WHERE r.status = 'new' ORDER BY r.created_at`,
      )
      .all()
      .map((r) => ({ ...(r as Record<string, unknown>), items: JSON.parse((r as { items: string }).items) }));
    return { customers: overview(db, perms(req)), requests: reqs, currency: settings(db).currency };
  });

  api.get('/custody/customers/:no', perm('storage', 'view'), (req) => {
    needCustody(req);
    const db = req.ctx.db!;
    const c = customerByNo(db, String(req.params.no));
    const ch = charges(req);
    return {
      customer: { customerNo: c.customer_no, name: c.name },
      currency: settings(db).currency,
      stored: storedFor(db, perms(req), c.id),
      docs: docsFor(db, c.id),
      requests: db
        .prepare(
          `SELECT id, kind, items, address, wanted_date wantedDate, note, status, reply, created_at createdAt FROM storage_requests
           WHERE customer_id = ? ORDER BY created_at DESC LIMIT 50`,
        )
        .all(c.id)
        .map((r) => ({
          ...(r as Record<string, unknown>),
          items: JSON.parse((r as { items: string }).items),
        })),
      ...(ch
        ? {
            plan: planFor(db, c.id),
            statements: statements(db, { customerId: c.id }),
            unpaid: unpaidTotal(db, c.id),
          }
        : { unpaid: { n: unpaidTotal(db, c.id).n } }),
    };
  });

  api.post('/custody/intake', perm('storage', 'manage'), (req) => {
    needCustody(req);
    const b = z
      .object({
        customerNo: z.string().min(1),
        date: Day.optional(),
        note: z.string().max(1000).nullable().optional(),
        items: z
          .array(
            z.object({
              wineNo: z.string().min(1),
              qty: z.number().int().min(1).max(600),
              dest: DestSchema,
              condition: z.string().max(500).nullable().optional(),
              declaredValue: Money.nullable().optional(),
            }),
          )
          .min(1)
          .max(100),
      })
      .parse(req.body);
    const db = req.ctx.db!;
    return db.transaction(() =>
      intakeBrought(db, perms(req), actor(req), b as Parameters<typeof intakeBrought>[3], (n) =>
        req.ctx.licensing?.assertRoom('bottles', n),
      ),
    )();
  });

  api.post('/custody/release', perm('storage', 'manage'), (req) => {
    needCustody(req);
    const b = z
      .object({
        customerNo: z.string().min(1),
        kind: z.enum(['pickup', 'delivery', 'buyback']),
        bottleNos: z.array(z.string()).max(3000).optional(),
        items: z
          .array(z.object({ wineNo: z.string(), qty: z.number().int().min(1) }))
          .max(500)
          .optional(),
        date: Day.optional(),
        note: z.string().max(1000).nullable().optional(),
        requestId: z.number().int().nullable().optional(),
        unitCost: Money.nullable().optional(),
        override: z.boolean().optional(),
      })
      .parse(req.body);
    if (b.kind === 'buyback' && !perms(req).functions.inventory?.includes('create'))
      throw new ApiError(403, 'forbidden');
    const db = req.ctx.db!;
    return db.transaction(() => releaseBottles(db, perms(req), actor(req), b))();
  });

  /** Find wines by number, producer or name — any wine, also ones the shop does not stock (for intake). */
  api.get('/custody/wines', perm('storage', 'manage'), (req) => {
    needCustody(req);
    const q = String(req.query.q ?? '').trim();
    if (q.length < 2) return [];
    const like = '%' + q.toLowerCase().replace(/[%_]/g, '') + '%';
    return req.ctx
      .db!.prepare(
        `SELECT wine_no wineNo, winery, name, vintage, volume_ml volumeMl FROM wines
         WHERE lower(wine_no) LIKE ? OR lower(winery) LIKE ? OR lower(name) LIKE ? OR search_key LIKE ?
         ORDER BY winery, name, vintage LIMIT 20`,
      )
      .all(like, like, like, like);
  });

  api.get('/custody/statements/:no', perm('storage', 'charges'), (req) => {
    needCustody(req);
    const db = req.ctx.db!;
    const st = statements(db, { statementNo: String(req.params.no) })[0];
    if (!st) throw new ApiError(404, 'notFound');
    return st;
  });

  api.get('/custody/docs/:no', perm('storage', 'view'), (req) => {
    needCustody(req);
    return docDetail(req.ctx.db!, perms(req), String(req.params.no));
  });

  api.post('/custody/requests/:id/decline', perm('storage', 'manage'), (req) => {
    needCustody(req);
    const b = z.object({ reason: z.string().trim().min(1).max(500) }).parse(req.body);
    const db = req.ctx.db!;
    const r = db
      .prepare(
        "SELECT r.id, c.customer_no, c.name FROM storage_requests r JOIN customers c ON c.id = r.customer_id WHERE r.id = ? AND r.status = 'new'",
      )
      .get(Number(req.params.id)) as { id: number; customer_no: string; name: string } | undefined;
    if (!r) throw badRequest('requestNotOpen');
    db.prepare(
      "UPDATE storage_requests SET status = 'declined', reply = ?, handled_by = ?, handled_at = ? WHERE id = ?",
    ).run(b.reason, req.ctx.user!.id, new Date().toISOString(), r.id);
    audit(db, actor(req), {
      category: 'storage',
      action: 'custodyRequestDeclined',
      objType: 'customer',
      objId: r.customer_no,
      objLabel: r.name,
      changes: { request: r.id, reason: b.reason },
    });
    return { ok: true };
  });

  // ---------------- charges (needs storage.charges) ----------------
  api.get('/custody/plan', perm('storage', 'charges'), (req) => {
    needCustody(req);
    return { plan: defaultPlan(req.ctx.db!), settings: custodySettings(req.ctx.db!) };
  });
  api.patch('/custody/plan', perm('storage', 'charges'), (req) => {
    needCustody(req);
    const b = PlanBody.parse(req.body);
    return savePlan(req.ctx.db!, actor(req), null, b as Parameters<typeof savePlan>[3]);
  });
  api.patch('/custody/settings', perm('storage', 'charges'), (req) => {
    needCustody(req);
    const b = z.object({ blockUnpaid: z.boolean() }).parse(req.body);
    return saveCustodySettings(req.ctx.db!, actor(req), b);
  });
  api.patch('/custody/customers/:no/plan', perm('storage', 'charges'), (req) => {
    needCustody(req);
    const db = req.ctx.db!;
    const c = customerByNo(db, String(req.params.no));
    const b = z.object({ plan: PlanBody.nullable() }).parse(req.body);
    return savePlan(db, actor(req), c, b.plan as Parameters<typeof savePlan>[3]);
  });
  api.get('/custody/charges', perm('storage', 'charges'), (req) => {
    needCustody(req);
    const db = req.ctx.db!;
    const q = z.object({ customerNo: z.string(), start: Day, end: Day }).parse(req.query);
    return computeCharge(db, customerByNo(db, q.customerNo).id, q.start, q.end);
  });
  api.get('/custody/periods', perm('storage', 'charges'), (req) => {
    const ref = today(req.ctx.db!);
    return {
      monthly: lastPeriod('monthly', ref),
      quarterly: lastPeriod('quarterly', ref),
      yearly: lastPeriod('yearly', ref),
    };
  });
  api.get('/custody/statements', perm('storage', 'charges'), (req) => {
    needCustody(req);
    const db = req.ctx.db!;
    const q = z
      .object({ status: z.enum(['unpaid', 'paid', 'void']).optional(), customerNo: z.string().optional() })
      .parse(req.query);
    return statements(db, {
      status: q.status,
      customerId: q.customerNo ? customerByNo(db, q.customerNo).id : undefined,
    });
  });
  api.post('/custody/statements', perm('storage', 'charges'), (req) => {
    needCustody(req);
    const b = z
      .object({
        start: Day,
        end: Day,
        customerNos: z.array(z.string()).max(1000).optional(),
        dryRun: z.boolean().optional(),
      })
      .parse(req.body);
    const db = req.ctx.db!;
    return db.transaction(() => createStatements(db, actor(req), b))();
  });
  api.post('/custody/statements/:no/status', perm('storage', 'charges'), (req) => {
    needCustody(req);
    const b = z
      .object({ status: z.enum(['paid', 'unpaid', 'void']), note: z.string().max(500).nullable().optional() })
      .parse(req.body);
    setStatementStatus(req.ctx.db!, actor(req), String(req.params.no), b.status, b.note);
    return { ok: true };
  });
}

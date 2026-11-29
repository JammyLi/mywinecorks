/**
 * Customer storage 寄放 (SPEC §24) — "custody" in code, so it is not confused with cellar storage
 * (locations). A bottle owned by a customer has status 'stored' while it is here and 'released' after it
 * leaves. Such bottles are never the client's stock: every stock, value, catalog and order query only
 * looks at 'in_stock' / 'reserved'.
 */
import { sees, type Permissions } from '@mwc/shared';
import type { DB } from '../db/registry.ts';
import { ApiError, badRequest, conflict, notFound } from '../errors.ts';
import { audit, type Actor } from './audit.ts';
import {
  cellarOfRack,
  clean,
  inScope,
  locationLabel,
  nextBottleNo,
  nextNo,
  scopeSql,
  settings,
  today,
} from './inventory.ts';
import { resolveDest, wineByNo, type Dest } from './stock.ts';

export type Basis = 'none' | 'bottle' | 'case' | 'slot' | 'flat';
export const BASES: Basis[] = ['none', 'bottle', 'case', 'slot', 'flat'];
export type Billing = 'monthly' | 'quarterly' | 'yearly';
/** Bottles per case for the per-case basis (a started case counts). */
export const CASE_SIZE = 12;
/** A storage month for per-bottle and per-case rates. */
export const MONTH_DAYS = 30;

const nowIso = () => new Date().toISOString();
const isDate = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s);

export interface CustomerRow {
  id: number;
  customer_no: string;
  name: string;
}
export function customerByNo(db: DB, no: string): CustomerRow {
  const c = db.prepare('SELECT id, customer_no, name FROM customers WHERE customer_no = ?').get(clean(no)) as
    CustomerRow | undefined;
  if (!c) throw new ApiError(404, 'customerNotFound');
  return c;
}

// ---------------------------------------------------------------- dates

/** Add whole months to a YYYY-MM-DD date (end of month clamps: 31 Jan + 1 month = 28/29 Feb). */
export function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d, last));
  return t.toISOString().slice(0, 10);
}
const dayNum = (d: string) => Math.round(Date.parse(d + 'T00:00:00Z') / 86400000);
const fromDay = (n: number) => new Date(n * 86400000).toISOString().slice(0, 10);

// ---------------------------------------------------------------- plans

export interface Plan {
  customerId: number | null;
  basis: Basis;
  rate: number;
  slots: number;
  freeMonthsBought: number;
  freeMonthsBrought: number;
  billing: Billing;
  note: string | null;
  /** True when this customer uses the default plan. */
  isDefault: boolean;
}
interface PlanRow {
  customer_id: number | null;
  basis: Basis;
  rate: number;
  slots: number;
  free_months_bought: number;
  free_months_brought: number;
  billing: Billing;
  note: string | null;
}
const toPlan = (r: PlanRow, isDefault: boolean): Plan => ({
  customerId: r.customer_id,
  basis: r.basis,
  rate: r.rate,
  slots: r.slots,
  freeMonthsBought: r.free_months_bought,
  freeMonthsBrought: r.free_months_brought,
  billing: r.billing,
  note: r.note,
  isDefault,
});
export function defaultPlan(db: DB): Plan {
  const r = db.prepare('SELECT * FROM storage_plans WHERE customer_id IS NULL').get() as PlanRow | undefined;
  return r
    ? toPlan(r, true)
    : {
        customerId: null,
        basis: 'none',
        rate: 0,
        slots: 0,
        freeMonthsBought: 0,
        freeMonthsBrought: 0,
        billing: 'monthly',
        note: null,
        isDefault: true,
      };
}
export function planFor(db: DB, customerId: number): Plan {
  const r = db.prepare('SELECT * FROM storage_plans WHERE customer_id = ?').get(customerId) as
    PlanRow | undefined;
  return r ? toPlan(r, false) : { ...defaultPlan(db), customerId, isDefault: true };
}

export interface PlanInput {
  basis: Basis;
  rate: number;
  slots?: number;
  freeMonthsBought?: number;
  freeMonthsBrought?: number;
  billing?: Billing;
  note?: string | null;
}
/** Save the default plan (customer null) or a customer's own plan; `null` input removes the customer's plan. */
export function savePlan(db: DB, who: Actor, customer: CustomerRow | null, input: PlanInput | null) {
  const before = customer ? planFor(db, customer.id) : defaultPlan(db);
  if (input === null) {
    if (!customer) throw badRequest('defaultPlanRequired');
    db.prepare('DELETE FROM storage_plans WHERE customer_id = ?').run(customer.id);
  } else {
    if (!BASES.includes(input.basis)) throw badRequest('badBasis');
    const ints = [input.rate, input.slots ?? 0, input.freeMonthsBought ?? 0, input.freeMonthsBrought ?? 0];
    if (
      ints.some((n) => !Number.isInteger(n) || n < 0) ||
      (input.freeMonthsBought ?? 0) > 120 ||
      (input.freeMonthsBrought ?? 0) > 120
    )
      throw badRequest('badNumber');
    if (input.basis === 'slot' && !(input.slots! > 0)) throw badRequest('slotsRequired');
    const row = [
      input.basis,
      input.rate,
      input.slots ?? 0,
      input.freeMonthsBought ?? 0,
      input.freeMonthsBrought ?? 0,
      input.billing ?? 'monthly',
      clean(input.note) || null,
      who.id,
      nowIso(),
    ];
    if (customer)
      db.prepare(
        `INSERT INTO storage_plans (customer_id, basis, rate, slots, free_months_bought, free_months_brought, billing, note, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(customer_id) DO UPDATE SET basis = excluded.basis, rate = excluded.rate, slots = excluded.slots,
           free_months_bought = excluded.free_months_bought, free_months_brought = excluded.free_months_brought,
           billing = excluded.billing, note = excluded.note, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      ).run(customer.id, ...row);
    else
      db.prepare(
        `UPDATE storage_plans SET basis = ?, rate = ?, slots = ?, free_months_bought = ?, free_months_brought = ?, billing = ?, note = ?, updated_by = ?, updated_at = ?
         WHERE customer_id IS NULL`,
      ).run(...row);
  }
  const after = customer ? planFor(db, customer.id) : defaultPlan(db);
  const changes: Record<string, unknown> = {};
  for (const k of [
    'basis',
    'rate',
    'slots',
    'freeMonthsBought',
    'freeMonthsBrought',
    'billing',
    'isDefault',
  ] as const)
    if (before[k] !== after[k]) changes[k] = [before[k], after[k]];
  audit(db, who, {
    category: 'storage',
    action: 'custodyPlanChanged',
    objType: customer ? 'customer' : 'settings',
    objId: customer ? customer.customer_no : 'custody',
    objLabel: customer ? customer.name : undefined,
    changes,
  });
  return after;
}

// ---------------------------------------------------------------- intake

export function newDoc(
  db: DB,
  who: Actor,
  kind: 'intake' | 'release',
  customerId: number,
  source: string,
  at: string,
  extra: { orderId?: number | null; requestId?: number | null; note?: string | null } = {},
) {
  const docNo = nextNo(
    db,
    kind === 'intake' ? 'custodyIn' : 'custodyOut',
    kind === 'intake' ? 'SI-' : 'SR-',
    5,
  );
  const id = Number(
    db
      .prepare(
        `INSERT INTO storage_docs (doc_no, kind, customer_id, source, order_id, request_id, at, note, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        docNo,
        kind,
        customerId,
        source,
        extra.orderId ?? null,
        extra.requestId ?? null,
        at,
        clean(extra.note) || null,
        who.id,
        nowIso(),
      ).lastInsertRowid,
  );
  return { id, docNo };
}

const insStay = (db: DB) =>
  db.prepare(
    `INSERT INTO storage_stays (bottle_id, customer_id, origin, in_doc_id, in_at, free_until, declared_value, condition)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );

export interface IntakeItem {
  wineNo: string;
  qty: number;
  dest: Dest;
  condition?: string | null;
  /** Declared value per bottle, minor units of the base currency. */
  declaredValue?: number | null;
}
export interface IntakeBody {
  customerNo: string;
  date?: string;
  note?: string | null;
  items: IntakeItem[];
}

/** Wines the customer brings in: new bottles (own numbers and labels), owned by the customer. */
export function intakeBrought(
  db: DB,
  p: Permissions,
  who: Actor,
  body: IntakeBody,
  assertRoom?: (n: number) => void,
) {
  const c = customerByNo(db, body.customerNo);
  if (!body.items?.length) throw badRequest('noItems');
  const date = body.date ?? today(db);
  if (!isDate(date)) throw badRequest('badDate');
  const total = body.items.reduce((n, i) => n + Number(i.qty), 0);
  for (const i of body.items)
    if (!Number.isInteger(i.qty) || i.qty < 1 || i.qty > 600) throw badRequest('badQty');
  assertRoom?.(total);
  const plan = planFor(db, c.id);
  const free = plan.freeMonthsBrought > 0 ? addMonths(date, plan.freeMonthsBrought) : null;
  const doc = newDoc(db, who, 'intake', c.id, 'brought', date, { note: body.note });
  const insB = db.prepare(
    "INSERT INTO bottles (bottle_no, wine_id, lot_id, case_id, rack_id, status, owner_customer_id, condition, created_at) VALUES (?, ?, NULL, ?, ?, 'stored', ?, ?, ?)",
  );
  const stay = insStay(db);
  const out: { wineNo: string; bottleNos: string[]; location: string; caseNo: string | null }[] = [];
  for (const it of body.items) {
    const w = wineByNo(db, it.wineNo);
    const dest = resolveDest(db, p, it.dest);
    const value = it.declaredValue == null ? null : Number(it.declaredValue);
    if (value !== null && (!Number.isInteger(value) || value < 0)) throw badRequest('badNumber');
    const cond = clean(it.condition) || null;
    const nos: string[] = [];
    for (let k = 0; k < it.qty; k++) {
      const no = nextBottleNo(db);
      const id = Number(insB.run(no, w.id, dest.caseId, dest.rackId, c.id, cond, nowIso()).lastInsertRowid);
      stay.run(id, c.id, 'brought', doc.id, date, free, value, cond);
      nos.push(no);
    }
    out.push({ wineNo: w.wine_no, bottleNos: nos, location: dest.label, caseNo: dest.caseNo });
    audit(db, who, {
      category: 'storage',
      action: 'custodyIn',
      objType: 'wine',
      objId: w.wine_no,
      objLabel: `${w.name} ${w.vintage}`,
      changes: {
        doc: doc.docNo,
        customer: `${c.customer_no} ${c.name}`,
        qty: it.qty,
        bottles: `${nos[0]} – ${nos.at(-1)}`,
        location: dest.label,
        ...(value !== null ? { declaredValue: value } : {}),
        ...(cond ? { condition: cond } : {}),
      },
    });
  }
  return { docNo: doc.docNo, items: out };
}

/**
 * Called by shipOrder for an order with delivery 'storage': the shipped bottles stay where they are and
 * now belong to the order's customer. The sale is recorded by the order as usual.
 */
export function intakeFromOrder(
  db: DB,
  who: Actor,
  order: { id: number; order_no: string; customer_id: number | null },
  bottleIds: number[],
  at: string,
) {
  if (!order.customer_id) throw badRequest('customerRequired');
  if (!bottleIds.length) return null;
  const date = at.slice(0, 10);
  const plan = planFor(db, order.customer_id);
  const free = plan.freeMonthsBought > 0 ? addMonths(date, plan.freeMonthsBought) : null;
  const doc = newDoc(db, who, 'intake', order.customer_id, 'order', date, { orderId: order.id });
  const upd = db.prepare(
    "UPDATE bottles SET status = 'stored', owner_customer_id = ?, out_at = NULL WHERE id = ?",
  );
  const stay = insStay(db);
  for (const id of bottleIds) {
    upd.run(order.customer_id, id);
    stay.run(id, order.customer_id, 'bought', doc.id, date, free, null, null);
  }
  const c = db.prepare('SELECT customer_no, name FROM customers WHERE id = ?').get(order.customer_id) as {
    customer_no: string;
    name: string;
  };
  audit(db, who, {
    category: 'storage',
    action: 'custodyIn',
    objType: 'order',
    objId: order.order_no,
    objLabel: undefined,
    changes: {
      doc: doc.docNo,
      customer: `${c.customer_no} ${c.name}`,
      qty: bottleIds.length,
      source: 'order',
    },
  });
  return doc.docNo;
}

// ---------------------------------------------------------------- release

export interface ReleaseBody {
  customerNo: string;
  kind: 'pickup' | 'delivery' | 'buyback';
  /** Scanned bottle numbers, or … */
  bottleNos?: string[];
  /** … quantities per wine (oldest bottles first). */
  items?: { wineNo: string; qty: number }[];
  date?: string;
  note?: string | null;
  requestId?: number | null;
  /** Buy-back only: what the client pays per bottle, minor units of the base currency. */
  unitCost?: number | null;
  /** Release even though statements are unpaid (needs storage.charges). */
  override?: boolean;
}

export function unpaidTotal(db: DB, customerId: number) {
  const r = db
    .prepare(
      "SELECT COUNT(*) n, COALESCE(SUM(amount), 0) amount FROM storage_statements WHERE customer_id = ? AND status = 'unpaid'",
    )
    .get(customerId) as { n: number; amount: number };
  return r;
}

export function releaseBottles(db: DB, p: Permissions, who: Actor, body: ReleaseBody) {
  const c = customerByNo(db, body.customerNo);
  const date = body.date ?? today(db);
  if (!isDate(date)) throw badRequest('badDate');
  if (!['pickup', 'delivery', 'buyback'].includes(body.kind)) throw badRequest('badKind');
  const cs = custodySettings(db);
  if (cs.blockUnpaid && body.kind !== 'buyback') {
    const u = unpaidTotal(db, c.id);
    if (u.n && !(body.override && p.functions.storage?.includes('charges')))
      throw new ApiError(409, 'custodyUnpaid', { statements: u.n });
  }
  const own = db.prepare(
    'SELECT b.id, b.bottle_no, b.wine_id, b.rack_id, b.status, b.owner_customer_id FROM bottles b WHERE b.bottle_no = ?',
  );
  const ids: { id: number; bottle_no: string; wine_id: number; rack_id: number }[] = [];
  const seen = new Set<number>();
  for (const raw of body.bottleNos ?? []) {
    const b = own.get(clean(raw).toUpperCase().replace(/^MW:/, '')) as
      | {
          id: number;
          bottle_no: string;
          wine_id: number;
          rack_id: number;
          status: string;
          owner_customer_id: number | null;
        }
      | undefined;
    if (!b || !inScope(p, cellarOfRack(db, b.rack_id)!))
      throw new ApiError(404, 'bottleNotFound', { bottleNo: raw });
    if (b.status !== 'stored' || b.owner_customer_id !== c.id)
      throw new ApiError(400, 'bottleNotStoredFor', { bottleNo: b.bottle_no });
    if (!seen.has(b.id)) (seen.add(b.id), ids.push(b));
  }
  for (const it of body.items ?? []) {
    const w = wineByNo(db, it.wineNo);
    if (!Number.isInteger(it.qty) || it.qty < 1) throw badRequest('badQty');
    const rows = db
      .prepare(
        `SELECT b.id, b.bottle_no, b.wine_id, b.rack_id FROM bottles b JOIN racks k ON k.id = b.rack_id JOIN lockers l ON l.id = k.locker_id
         WHERE b.wine_id = ? AND b.status = 'stored' AND b.owner_customer_id = ? AND ${scopeSql(p, 'l.cellar_id')}
         ORDER BY b.bottle_no`,
      )
      .all(w.id, c.id) as { id: number; bottle_no: string; wine_id: number; rack_id: number }[];
    const free = rows.filter((r) => !seen.has(r.id));
    if (free.length < it.qty)
      throw new ApiError(400, 'notEnoughStored', { wineNo: w.wine_no, have: free.length, want: it.qty });
    for (const r of free.slice(0, it.qty)) (seen.add(r.id), ids.push(r));
  }
  if (!ids.length) throw badRequest('noItems');

  const doc = newDoc(db, who, 'release', c.id, body.kind, date, {
    note: body.note,
    requestId: body.requestId ?? null,
  });
  const closeStay = db.prepare(
    'UPDATE storage_stays SET out_at = ?, out_doc_id = ? WHERE bottle_id = ? AND out_at IS NULL',
  );
  let lotId: number | null = null;
  if (body.kind === 'buyback') {
    const base = settings(db).currency;
    const unit = sees(p, 'seeCost') && body.unitCost != null ? Number(body.unitCost) : null;
    if (unit !== null && (!Number.isInteger(unit) || unit < 0)) throw badRequest('badNumber');
    // One lot per wine (cost is per wine); created lazily below.
    const lots = new Map<number, number>();
    const mkLot = (wineId: number) => {
      if (!lots.has(wineId))
        lots.set(
          wineId,
          Number(
            db
              .prepare(
                'INSERT INTO lots (wine_id, unit_cost, currency, base_unit_cost, purchase_date, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
              )
              .run(wineId, unit, base, unit, date, `${doc.docNo} ${c.customer_no}`, nowIso()).lastInsertRowid,
          ),
        );
      return lots.get(wineId)!;
    };
    for (const b of ids) {
      lotId = mkLot(b.wine_id);
      db.prepare(
        "UPDATE bottles SET status = 'in_stock', owner_customer_id = NULL, lot_id = ? WHERE id = ?",
      ).run(lotId, b.id);
      closeStay.run(date, doc.id, b.id);
    }
  } else {
    const upd = db.prepare("UPDATE bottles SET status = 'released', out_at = ? WHERE id = ?");
    for (const b of ids) {
      upd.run(date, b.id);
      closeStay.run(date, doc.id, b.id);
    }
  }
  if (body.requestId)
    db.prepare(
      "UPDATE storage_requests SET status = 'done', doc_id = ?, handled_by = ?, handled_at = ? WHERE id = ?",
    ).run(doc.id, who.id, nowIso(), body.requestId);
  const byWine = new Map<number, string[]>();
  for (const b of ids) byWine.set(b.wine_id, [...(byWine.get(b.wine_id) ?? []), b.bottle_no]);
  for (const [wineId, nos] of byWine) {
    const w = db.prepare('SELECT wine_no, name, vintage FROM wines WHERE id = ?').get(wineId) as {
      wine_no: string;
      name: string;
      vintage: string;
    };
    audit(db, who, {
      category: 'storage',
      action: body.kind === 'buyback' ? 'custodyBuyback' : 'custodyOut',
      objType: 'wine',
      objId: w.wine_no,
      objLabel: `${w.name} ${w.vintage}`,
      changes: {
        doc: doc.docNo,
        customer: `${c.customer_no} ${c.name}`,
        kind: body.kind,
        qty: nos.length,
        bottles: nos.join(', '),
        ...(body.kind === 'buyback' && body.unitCost != null && sees(p, 'seeCost')
          ? { unitCost: body.unitCost }
          : {}),
      },
    });
  }
  return { docNo: doc.docNo, bottles: ids.length };
}

// ---------------------------------------------------------------- what is stored

export function storedFor(db: DB, p: Permissions, customerId: number) {
  const sc = scopeSql(p, 'l.cellar_id');
  const rows = db
    .prepare(
      `SELECT w.wine_no wineNo, w.winery, w.name, w.vintage, w.volume_ml volumeMl, b.bottle_no bottleNo, b.rack_id rackId,
              c.case_no caseNo, s.in_at inAt, s.origin, s.free_until freeUntil, s.declared_value declaredValue, s.condition
       FROM bottles b JOIN wines w ON w.id = b.wine_id JOIN racks k ON k.id = b.rack_id JOIN lockers l ON l.id = k.locker_id
       LEFT JOIN cases c ON c.id = b.case_id
       LEFT JOIN storage_stays s ON s.bottle_id = b.id AND s.out_at IS NULL
       WHERE b.status = 'stored' AND b.owner_customer_id = ? AND ${sc}
       ORDER BY w.winery, w.name, w.vintage, b.bottle_no`,
    )
    .all(customerId) as {
    wineNo: string;
    winery: string;
    name: string;
    vintage: string;
    volumeMl: number;
    bottleNo: string;
    rackId: number;
    caseNo: string | null;
    inAt: string;
    origin: string;
    freeUntil: string | null;
    declaredValue: number | null;
    condition: string | null;
  }[];
  const labels = new Map<number, string>();
  const groups = new Map<
    string,
    {
      wineNo: string;
      winery: string;
      name: string;
      vintage: string;
      volumeMl: number;
      qty: number;
      since: string;
      declaredValue: number | null;
      bottles: {
        bottleNo: string;
        location: string;
        caseNo: string | null;
        inAt: string;
        origin: string;
        freeUntil: string | null;
        condition: string | null;
      }[];
    }
  >();
  for (const r of rows) {
    if (!labels.has(r.rackId)) labels.set(r.rackId, locationLabel(db, r.rackId));
    const g =
      groups.get(r.wineNo) ??
      groups
        .set(r.wineNo, {
          wineNo: r.wineNo,
          winery: r.winery,
          name: r.name,
          vintage: r.vintage,
          volumeMl: r.volumeMl,
          qty: 0,
          since: r.inAt,
          declaredValue: null,
          bottles: [],
        })
        .get(r.wineNo)!;
    g.qty++;
    if (r.inAt < g.since) g.since = r.inAt;
    if (r.declaredValue != null) g.declaredValue = (g.declaredValue ?? 0) + r.declaredValue;
    g.bottles.push({
      bottleNo: r.bottleNo,
      location: labels.get(r.rackId)!,
      caseNo: r.caseNo,
      inAt: r.inAt,
      origin: r.origin,
      freeUntil: r.freeUntil,
      condition: r.condition,
    });
  }
  return [...groups.values()];
}

/** Customers with bottles in storage (or unpaid statements), for the 寄放 overview. */
export function overview(db: DB, p: Permissions) {
  const sc = scopeSql(p, 'l.cellar_id');
  const charges = !!p.functions.storage?.includes('charges');
  const rows = db
    .prepare(
      `SELECT cu.customer_no customerNo, cu.name,
         (SELECT COUNT(*) FROM bottles b JOIN racks k ON k.id = b.rack_id JOIN lockers l ON l.id = k.locker_id
           WHERE b.owner_customer_id = cu.id AND b.status = 'stored' AND ${sc}) bottles,
         (SELECT COUNT(DISTINCT b.wine_id) FROM bottles b WHERE b.owner_customer_id = cu.id AND b.status = 'stored') wines,
         (SELECT MIN(s.in_at) FROM storage_stays s WHERE s.customer_id = cu.id AND s.out_at IS NULL) since,
         (SELECT COUNT(*) FROM storage_statements st WHERE st.customer_id = cu.id AND st.status = 'unpaid') unpaid,
         (SELECT COALESCE(SUM(amount),0) FROM storage_statements st WHERE st.customer_id = cu.id AND st.status = 'unpaid') unpaidAmount,
         (SELECT COUNT(*) FROM storage_requests r WHERE r.customer_id = cu.id AND r.status = 'new') requests
       FROM customers cu
       WHERE EXISTS (SELECT 1 FROM bottles b WHERE b.owner_customer_id = cu.id AND b.status = 'stored')
          OR EXISTS (SELECT 1 FROM storage_statements st WHERE st.customer_id = cu.id AND st.status = 'unpaid')
          OR EXISTS (SELECT 1 FROM storage_requests r WHERE r.customer_id = cu.id AND r.status = 'new')
       ORDER BY cu.name`,
    )
    .all() as Record<string, unknown>[];
  return rows.map((r) => (charges ? r : { ...r, unpaidAmount: undefined }));
}

export function docsFor(db: DB, customerId: number) {
  return db
    .prepare(
      `SELECT d.doc_no docNo, d.kind, d.source, d.at, d.note, o.order_no orderNo,
              (SELECT COUNT(*) FROM storage_stays s WHERE s.in_doc_id = d.id OR s.out_doc_id = d.id) bottles
       FROM storage_docs d LEFT JOIN orders o ON o.id = d.order_id WHERE d.customer_id = ? ORDER BY d.at DESC, d.id DESC LIMIT 200`,
    )
    .all(customerId);
}

/** One receipt (intake or release) with its bottles, for printing. */
export function docDetail(db: DB, p: Permissions, docNo: string) {
  const d = db
    .prepare(
      `SELECT d.*, cu.customer_no, cu.name customer, o.order_no FROM storage_docs d JOIN customers cu ON cu.id = d.customer_id
       LEFT JOIN orders o ON o.id = d.order_id WHERE d.doc_no = ?`,
    )
    .get(clean(docNo)) as
    | {
        id: number;
        doc_no: string;
        kind: string;
        source: string;
        at: string;
        note: string | null;
        customer_no: string;
        customer: string;
        order_no: string | null;
      }
    | undefined;
  if (!d) throw notFound();
  const col = d.kind === 'intake' ? 's.in_doc_id' : 's.out_doc_id';
  const bottles = db
    .prepare(
      `SELECT b.bottle_no bottleNo, b.rack_id rackId, w.wine_no wineNo, w.winery, w.name, w.vintage, w.volume_ml volumeMl,
              s.declared_value declaredValue, s.condition, s.in_at inAt
       FROM storage_stays s JOIN bottles b ON b.id = s.bottle_id JOIN wines w ON w.id = b.wine_id
       WHERE ${col} = ? ORDER BY w.winery, w.name, b.bottle_no`,
    )
    .all(d.id) as { rackId: number; [k: string]: unknown }[];
  return {
    docNo: d.doc_no,
    kind: d.kind,
    source: d.source,
    at: d.at,
    note: d.note,
    orderNo: d.order_no,
    customer: { customerNo: d.customer_no, name: d.customer },
    bottles: bottles.map(({ rackId, ...b }) => ({
      ...b,
      location: inScope(p, cellarOfRack(db, rackId)!) ? locationLabel(db, rackId) : null,
    })),
  };
}

// ---------------------------------------------------------------- charges

export interface Charge {
  basis: Basis;
  quantity: number;
  rate: number;
  amount: number;
  detail: { wineNo: string; name: string; vintage: string; bottleDays: number }[];
  /** Days in the period with at least one chargeable bottle stored. */
  activeDays: number;
}

/**
 * What a customer owes for [start, end] (both inclusive), from the bottle stays:
 * - bottle: rate × chargeable bottle-days ÷ 30
 * - case:   rate × case-days ÷ 30, where each day counts ⌈bottles ÷ 12⌉ cases
 * - slot:   rate × slots × months in the period (whole months; partial months by days ÷ 30)
 * - flat:   rate × months in the period
 * Free periods (free_until) apply to the bottle and case bases. Slot and flat are only charged when the
 * customer had bottles stored at some point in the period.
 */
export function computeCharge(
  db: DB,
  customerId: number,
  start: string,
  end: string,
  plan = planFor(db, customerId),
): Charge {
  if (!isDate(start) || !isDate(end) || end < start) throw badRequest('badPeriod');
  const s0 = dayNum(start);
  const s1 = dayNum(end);
  const stays = db
    .prepare(
      `SELECT s.in_at, s.out_at, s.free_until, w.wine_no, w.name, w.vintage FROM storage_stays s
       JOIN bottles b ON b.id = s.bottle_id JOIN wines w ON w.id = b.wine_id
       WHERE s.customer_id = ? AND s.in_at <= ? AND (s.out_at IS NULL OR s.out_at > ?)`,
    )
    .all(customerId, end, start) as {
    in_at: string;
    out_at: string | null;
    free_until: string | null;
    wine_no: string;
    name: string;
    vintage: string;
  }[];
  // A bottle is charged from its in-day up to the day before its out-day.
  const perDay = new Map<number, number>();
  const anyDay = new Set<number>();
  const detail = new Map<string, Charge['detail'][number]>();
  for (const st of stays) {
    const a = Math.max(s0, dayNum(st.in_at));
    const b = Math.min(s1, st.out_at ? dayNum(st.out_at) - 1 : s1);
    if (b < a) continue;
    for (let d = a; d <= b; d++) anyDay.add(d);
    const fa = Math.max(a, st.free_until ? dayNum(st.free_until) : a);
    if (b < fa) continue;
    for (let d = fa; d <= b; d++) perDay.set(d, (perDay.get(d) ?? 0) + 1);
    const key = st.wine_no;
    const g =
      detail.get(key) ??
      detail.set(key, { wineNo: st.wine_no, name: st.name, vintage: st.vintage, bottleDays: 0 }).get(key)!;
    g.bottleDays += b - fa + 1;
  }
  let quantity = 0;
  if (plan.basis === 'bottle') quantity = [...perDay.values()].reduce((n, v) => n + v, 0);
  else if (plan.basis === 'case')
    quantity = [...perDay.values()].reduce((n, v) => n + Math.ceil(v / CASE_SIZE), 0);
  else if (plan.basis === 'slot' || plan.basis === 'flat')
    quantity = anyDay.size ? monthsIn(start, end) * (plan.basis === 'slot' ? plan.slots : 1) : 0;
  const amount =
    plan.basis === 'bottle' || plan.basis === 'case'
      ? Math.round((plan.rate * quantity) / MONTH_DAYS)
      : plan.basis === 'none'
        ? 0
        : Math.round(plan.rate * quantity);
  return {
    basis: plan.basis,
    quantity: Math.round(quantity * 100) / 100,
    rate: plan.rate,
    amount,
    detail: [...detail.values()].sort((x, y) => y.bottleDays - x.bottleDays),
    activeDays: plan.basis === 'bottle' || plan.basis === 'case' ? perDay.size : anyDay.size,
  };
}

/** Whole calendar months in [start, end]; a partial month counts by its days ÷ 30. */
export function monthsIn(start: string, end: string): number {
  let n = 0;
  let cur = start;
  while (cur <= end) {
    const next = addMonths(cur, 1);
    const last = fromDay(dayNum(next) - 1);
    if (last <= end) {
      n += 1;
      cur = next;
    } else {
      n += (dayNum(end) - dayNum(cur) + 1) / MONTH_DAYS;
      break;
    }
  }
  return Math.round(n * 100) / 100;
}

/** The billing period that ends just before `ref` for a billing cycle (monthly / quarterly / yearly). */
export function lastPeriod(billing: Billing, ref: string): { start: string; end: string } {
  const [y, m] = ref.split('-').map(Number);
  if (billing === 'monthly') {
    const start = addMonths(`${y}-${String(m).padStart(2, '0')}-01`, -1);
    return { start, end: fromDay(dayNum(addMonths(start, 1)) - 1) };
  }
  if (billing === 'quarterly') {
    const q0 = Math.floor((m - 1) / 3) * 3 + 1;
    const start = addMonths(`${y}-${String(q0).padStart(2, '0')}-01`, -3);
    return { start, end: fromDay(dayNum(addMonths(start, 3)) - 1) };
  }
  return { start: `${y - 1}-01-01`, end: `${y - 1}-12-31` };
}

export interface StatementsBody {
  start: string;
  end: string;
  /** Only these customers; default: everyone with a charge in the period and no statement for it yet. */
  customerNos?: string[];
  dryRun?: boolean;
}
export function createStatements(db: DB, who: Actor, body: StatementsBody) {
  const { start, end } = body;
  if (!isDate(start) || !isDate(end) || end < start) throw badRequest('badPeriod');
  const ids = body.customerNos?.length
    ? body.customerNos.map((n) => customerByNo(db, n).id)
    : (
        db
          .prepare(
            'SELECT DISTINCT customer_id id FROM storage_stays WHERE in_at <= ? AND (out_at IS NULL OR out_at > ?)',
          )
          .all(end, start) as { id: number }[]
      ).map((r) => r.id);
  const cur = settings(db).currency;
  const made: {
    statementNo: string | null;
    customerNo: string;
    name: string;
    amount: number;
    quantity: number;
    basis: Basis;
    skipped?: string;
  }[] = [];
  for (const id of ids) {
    const c = db.prepare('SELECT customer_no, name FROM customers WHERE id = ?').get(id) as {
      customer_no: string;
      name: string;
    };
    const exists = db
      .prepare(
        "SELECT statement_no FROM storage_statements WHERE customer_id = ? AND period_start = ? AND period_end = ? AND status <> 'void'",
      )
      .get(id, start, end) as { statement_no: string } | undefined;
    const ch = computeCharge(db, id, start, end);
    const row = {
      customerNo: c.customer_no,
      name: c.name,
      amount: ch.amount,
      quantity: ch.quantity,
      basis: ch.basis,
    };
    if (exists) {
      made.push({ ...row, statementNo: exists.statement_no, skipped: 'exists' });
      continue;
    }
    if (ch.basis === 'none' || ch.amount <= 0) {
      made.push({ ...row, statementNo: null, skipped: ch.basis === 'none' ? 'noPlan' : 'nothingDue' });
      continue;
    }
    if (body.dryRun) {
      made.push({ ...row, statementNo: null });
      continue;
    }
    const no = nextNo(db, 'custodyStatement', 'ST-', 5);
    db.prepare(
      `INSERT INTO storage_statements (statement_no, customer_id, period_start, period_end, basis, quantity, rate, amount, currency, detail, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      no,
      id,
      start,
      end,
      ch.basis,
      ch.quantity,
      ch.rate,
      ch.amount,
      cur,
      JSON.stringify(ch.detail),
      who.id,
      nowIso(),
    );
    audit(db, who, {
      category: 'storage',
      action: 'custodyStatement',
      objType: 'customer',
      objId: c.customer_no,
      objLabel: c.name,
      changes: {
        statement: no,
        period: `${start} – ${end}`,
        basis: ch.basis,
        quantity: ch.quantity,
        amount: ch.amount,
        currency: cur,
      },
    });
    made.push({ ...row, statementNo: no });
  }
  return made;
}

export function statements(db: DB, opts: { customerId?: number; status?: string; statementNo?: string }) {
  const where = ['1=1'];
  const args: unknown[] = [];
  if (opts.statementNo) (where.push('st.statement_no = ?'), args.push(opts.statementNo));
  if (opts.customerId) (where.push('st.customer_id = ?'), args.push(opts.customerId));
  if (opts.status) (where.push('st.status = ?'), args.push(opts.status));
  return db
    .prepare(
      `SELECT st.statement_no statementNo, cu.customer_no customerNo, cu.name, st.period_start periodStart, st.period_end periodEnd,
              st.basis, st.quantity, st.rate, st.amount, st.currency, st.status, st.paid_at paidAt, st.paid_note paidNote,
              st.void_reason voidReason, st.created_at createdAt, st.detail
       FROM storage_statements st JOIN customers cu ON cu.id = st.customer_id WHERE ${where.join(' AND ')}
       ORDER BY st.period_end DESC, cu.name LIMIT 500`,
    )
    .all(...args)
    .map((r) => ({
      ...(r as Record<string, unknown>),
      detail: JSON.parse((r as { detail: string }).detail),
    }));
}

export function setStatementStatus(
  db: DB,
  who: Actor,
  no: string,
  to: 'paid' | 'unpaid' | 'void',
  note?: string | null,
) {
  const st = db
    .prepare(
      'SELECT st.*, cu.customer_no, cu.name FROM storage_statements st JOIN customers cu ON cu.id = st.customer_id WHERE statement_no = ?',
    )
    .get(clean(no)) as
    | { id: number; status: string; statement_no: string; customer_no: string; name: string; amount: number }
    | undefined;
  if (!st) throw notFound();
  if (st.status === 'void') throw conflict('statementVoid');
  if (to === 'void' && !clean(note)) throw badRequest('reasonRequired');
  if (to === st.status) return;
  if (to === 'paid')
    db.prepare("UPDATE storage_statements SET status = 'paid', paid_at = ?, paid_note = ? WHERE id = ?").run(
      today(db),
      clean(note) || null,
      st.id,
    );
  else if (to === 'unpaid')
    db.prepare(
      "UPDATE storage_statements SET status = 'unpaid', paid_at = NULL, paid_note = NULL WHERE id = ?",
    ).run(st.id);
  else
    db.prepare("UPDATE storage_statements SET status = 'void', void_reason = ? WHERE id = ?").run(
      clean(note),
      st.id,
    );
  audit(db, who, {
    category: 'storage',
    action: 'custodyStatementStatus',
    objType: 'customer',
    objId: st.customer_no,
    objLabel: st.name,
    changes: {
      statement: st.statement_no,
      status: [st.status, to],
      ...(clean(note) ? { note: clean(note) } : {}),
    },
  });
}

// ---------------------------------------------------------------- settings

export interface CustodySettings {
  /** Pick-up/delivery is refused while the customer has unpaid statements (staff with charges may override). */
  blockUnpaid: boolean;
}
export function custodySettings(db: DB): CustodySettings {
  const r = db.prepare("SELECT value FROM settings WHERE key = 'custody'").get() as
    { value: string } | undefined;
  return { blockUnpaid: false, ...(r ? (JSON.parse(r.value) as Partial<CustodySettings>) : {}) };
}
export function saveCustodySettings(db: DB, who: Actor, s: CustodySettings) {
  const before = custodySettings(db);
  db.prepare(
    "INSERT INTO settings (key, value) VALUES ('custody', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(JSON.stringify(s));
  if (before.blockUnpaid !== s.blockUnpaid)
    audit(db, who, {
      category: 'settings',
      action: 'custodySettingsChanged',
      objType: 'settings',
      objId: 'custody',
      objLabel: undefined,
      changes: { blockUnpaid: [before.blockUnpaid, s.blockUnpaid] },
    });
  return s;
}

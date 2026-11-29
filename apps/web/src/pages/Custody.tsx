/** Customer storage 寄放 (SPEC §24) — "custody" in code, so it is not confused with cellar storage. */
import { Fragment, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { fmtMoney, minorToInput, toMinor } from '@mwc/shared';
import { Dialog, Field, Seg, translate, useI18n, useToast } from '@mwc/ui';
import { api } from '../api.ts';
import { qs, useApi, useFmt } from '../hooks.ts';
import { useSession } from '../session.tsx';
import {
  DestPicker,
  emptyDest,
  destBody,
  ErrorBox,
  splitCodes,
  useFilters,
  type DestValue,
} from '../inv.tsx';

type Basis = 'none' | 'bottle' | 'case' | 'slot' | 'flat';
type Billing = 'monthly' | 'quarterly' | 'yearly';
export interface Plan {
  basis: Basis;
  rate: number;
  slots: number;
  freeMonthsBought: number;
  freeMonthsBrought: number;
  billing: Billing;
  note: string | null;
  isDefault: boolean;
}
interface StoredWine {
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
    origin: 'bought' | 'brought';
    freeUntil: string | null;
    condition: string | null;
  }[];
}
interface Doc {
  docNo: string;
  kind: 'intake' | 'release';
  source: string;
  at: string;
  note: string | null;
  orderNo: string | null;
  bottles: number;
}
interface Statement {
  statementNo: string;
  customerNo: string;
  name: string;
  periodStart: string;
  periodEnd: string;
  basis: Basis;
  quantity: number;
  rate: number;
  amount: number;
  currency: string;
  status: 'unpaid' | 'paid' | 'void';
  paidAt: string | null;
  paidNote: string | null;
  voidReason: string | null;
  detail: { wineNo: string; name: string; vintage: string; bottleDays: number }[];
}
interface Request {
  id: number;
  kind: 'pickup' | 'delivery';
  items: { wineNo: string; qty: number; name?: string; vintage?: string }[];
  address: string | null;
  wantedDate: string | null;
  note: string | null;
  status: 'new' | 'done' | 'declined';
  createdAt: string;
  customerNo?: string;
  name?: string;
}

const wineLine = (w: { winery?: string; name?: string; vintage?: string }) =>
  [w.winery, w.name, w.vintage].filter(Boolean).join(' ');

// ------------------------------------------------------------------ overview

export function CustodyPage() {
  const { t } = useI18n();
  const f = useFmt();
  const nav = useNavigate();
  const { can } = useSession();
  const charges = can('storage', 'charges');
  const [tab, setTab] = useState<'customers' | 'requests' | 'statements' | 'plan'>('customers');
  const [intake, setIntake] = useState(false);
  const { data, error, reload } = useApi<{
    customers: {
      customerNo: string;
      name: string;
      bottles: number;
      wines: number;
      since: string | null;
      unpaid: number;
      unpaidAmount?: number;
      requests: number;
    }[];
    requests: Request[];
    currency: string;
  }>('/custody');
  const status = useApi<{ inPlan: boolean }>('/custody/status');
  if (status.data && !status.data.inPlan)
    return (
      <div className="page">
        <h1>{t('nav.custody')}</h1>
        <div className="card">{t('err.storageNotInPlan')}</div>
      </div>
    );
  const cur = data?.currency ?? 'TWD';
  const tabs: { value: typeof tab; label: string }[] = [
    { value: 'customers', label: t('custody.tab.customers') },
    {
      value: 'requests',
      label: t('custody.tab.requests') + (data?.requests.length ? ` (${data.requests.length})` : ''),
    },
    ...(charges
      ? [
          { value: 'statements' as const, label: t('custody.tab.statements') },
          { value: 'plan' as const, label: t('custody.tab.plan') },
        ]
      : []),
  ];
  return (
    <div className="page">
      <div className="page-head">
        <h1>{t('nav.custody')}</h1>
        <span className="sp" />
        {can('storage', 'manage') && (
          <button className="btn primary" onClick={() => setIntake(true)}>
            ＋ {t('custody.intake')}
          </button>
        )}
      </div>
      <p className="muted small">{t('custody.lead')}</p>
      <Seg value={tab} onChange={setTab} options={tabs} />
      <ErrorBox error={error} />
      {tab === 'customers' && (
        <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
          <table className="t">
            <thead>
              <tr>
                <th>{t('cu.no')}</th>
                <th>{t('cu.name')}</th>
                <th className="num">{t('custody.bottles')}</th>
                <th className="num">{t('custody.wines')}</th>
                <th>{t('custody.since')}</th>
                <th>{t('custody.unpaid')}</th>
              </tr>
            </thead>
            <tbody>
              {data?.customers.map((c) => (
                <tr key={c.customerNo} className="click" onClick={() => nav('/custody/' + c.customerNo)}>
                  <td className="code">{c.customerNo}</td>
                  <td>
                    <Link to={'/custody/' + c.customerNo}>{c.name}</Link>{' '}
                    {c.requests > 0 && <span className="tag gold">{t('custody.requestOpen')}</span>}
                  </td>
                  <td className="num">{f.num(c.bottles)}</td>
                  <td className="num">{f.num(c.wines)}</td>
                  <td>{c.since ?? '—'}</td>
                  <td>
                    {c.unpaid > 0 ? (
                      <span className="tag warn">
                        {c.unpaid}
                        {c.unpaidAmount !== undefined ? ` · ${f.money(c.unpaidAmount, cur)}` : ''}
                      </span>
                    ) : (
                      '—'
                    )}
                  </td>
                </tr>
              ))}
              {data?.customers.length === 0 && (
                <tr>
                  <td colSpan={6} className="muted">
                    {t('custody.none')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {tab === 'requests' && data && <RequestList requests={data.requests} onChanged={reload} showCustomer />}
      {tab === 'statements' && charges && <StatementsTab currency={cur} />}
      {tab === 'plan' && charges && <DefaultPlanCard currency={cur} />}
      {intake && (
        <IntakeDialog
          onClose={() => setIntake(false)}
          onDone={(customerNo) => {
            setIntake(false);
            nav('/custody/' + customerNo);
          }}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ one customer

export function CustodyCustomerPage() {
  const { no = '' } = useParams();
  const { t } = useI18n();
  const f = useFmt();
  const { can } = useSession();
  const [intake, setIntake] = useState(false);
  const [release, setRelease] = useState<{
    requestId?: number;
    items?: { wineNo: string; qty: number }[];
  } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const { data, error, reload } = useApi<{
    customer: { customerNo: string; name: string };
    currency: string;
    stored: StoredWine[];
    docs: Doc[];
    requests: Request[];
    plan?: Plan;
    statements?: Statement[];
    unpaid: { n: number; amount?: number };
  }>('/custody/customers/' + no);
  if (error)
    return (
      <div className="page">
        <ErrorBox error={error} />
      </div>
    );
  if (!data) return <div className="page muted">{t('loading')}</div>;
  const c = data.customer;
  const cur = data.currency;
  const total = data.stored.reduce((n, w) => n + w.qty, 0);
  const declared = data.stored.reduce((n, w) => n + (w.declaredValue ?? 0), 0);
  const openReq = data.requests.filter((r) => r.status === 'new');
  return (
    <div className="page">
      <div className="crumbs">
        <Link to="/custody">{t('nav.custody')}</Link> › <span>{c.name}</span>
      </div>
      <div className="page-head">
        <div className="wine-title">
          <h1>{c.name}</h1>
          <span className="muted">
            {c.customerNo} · {t('custody.bottlesN', { n: total })}
            {declared ? ` · ${t('custody.declared')} ${f.money(declared, cur)}` : ''}
          </span>
        </div>
        <span className="sp" />
        {can('storage', 'manage') && (
          <>
            <button className="btn" disabled={!total} onClick={() => setRelease({})}>
              {t('custody.release')}
            </button>
            <button className="btn primary" onClick={() => setIntake(true)}>
              ＋ {t('custody.intake')}
            </button>
          </>
        )}
      </div>
      {data.unpaid.n > 0 && (
        <div className="card warn">
          {t('custody.unpaidNote', { n: data.unpaid.n })}
          {data.unpaid.amount !== undefined ? ` · ${f.money(data.unpaid.amount, cur)}` : ''}
        </div>
      )}
      {openReq.length > 0 && (
        <RequestList
          requests={openReq}
          onChanged={reload}
          onFulfil={(r) =>
            setRelease({ requestId: r.id, items: r.items.map((i) => ({ wineNo: i.wineNo, qty: i.qty })) })
          }
        />
      )}

      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table className="t">
          <thead>
            <tr>
              <th>{t('custody.wine')}</th>
              <th className="num">{t('custody.qty')}</th>
              <th>{t('custody.since')}</th>
              <th className="num">{t('custody.declared')}</th>
            </tr>
          </thead>
          <tbody>
            {data.stored.map((w) => (
              <Fragment key={w.wineNo}>
                <tr className="click" onClick={() => setOpen(open === w.wineNo ? null : w.wineNo)}>
                  <td>
                    <span className="code">{w.wineNo}</span> {wineLine(w)}
                  </td>
                  <td className="num">{w.qty}</td>
                  <td>{w.since}</td>
                  <td className="num">{w.declaredValue != null ? f.money(w.declaredValue, cur) : '—'}</td>
                </tr>
                {open === w.wineNo && (
                  <tr>
                    <td colSpan={4}>
                      <table className="t small">
                        <tbody>
                          {w.bottles.map((b) => (
                            <tr key={b.bottleNo}>
                              <td className="code">
                                <Link to={'/bottles/' + b.bottleNo}>{b.bottleNo}</Link>
                              </td>
                              <td>
                                {b.location}
                                {b.caseNo ? ` · ${b.caseNo}` : ''}
                              </td>
                              <td>{b.inAt}</td>
                              <td>{t(`custody.origin.${b.origin}`)}</td>
                              <td>{b.freeUntil ? t('custody.freeUntil', { d: b.freeUntil }) : ''}</td>
                              <td className="muted">{b.condition ?? ''}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
            {!data.stored.length && (
              <tr>
                <td colSpan={4} className="muted">
                  {t('custody.nothingStored')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="grid g2" style={{ alignItems: 'start' }}>
        <div className="card">
          <h2>{t('custody.docs')}</h2>
          <table className="t small">
            <tbody>
              {data.docs.map((d) => (
                <tr key={d.docNo}>
                  <td className="code">
                    <a href={'/print/custody/' + d.docNo} target="_blank" rel="noreferrer">
                      {d.docNo}
                    </a>
                  </td>
                  <td>{d.at}</td>
                  <td>
                    {t(`custody.src.${d.source}`)}
                    {d.orderNo ? (
                      <>
                        {' · '}
                        <Link to={'/orders/' + d.orderNo}>{d.orderNo}</Link>
                      </>
                    ) : null}
                  </td>
                  <td className="num">{d.bottles}</td>
                </tr>
              ))}
              {!data.docs.length && (
                <tr>
                  <td className="muted">—</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {data.plan && (
          <div className="stack">
            <CustomerPlanCard customerNo={c.customerNo} plan={data.plan} currency={cur} onSaved={reload} />
            <div className="card">
              <h2>{t('custody.statements')}</h2>
              <StatementTable rows={data.statements ?? []} onChanged={reload} hideCustomer />
            </div>
          </div>
        )}
      </div>

      {intake && (
        <IntakeDialog
          customer={c}
          onClose={() => setIntake(false)}
          onDone={() => {
            setIntake(false);
            reload();
          }}
        />
      )}
      {release && (
        <ReleaseDialog
          customer={c}
          stored={data.stored}
          unpaid={data.unpaid.n}
          currency={cur}
          requestId={release.requestId}
          preset={release.items}
          onClose={() => setRelease(null)}
          onDone={() => {
            setRelease(null);
            reload();
          }}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ intake

interface IntakeRow {
  wine: { wineNo: string; winery: string; name: string; vintage: string } | null;
  qty: string;
  condition: string;
  value: string;
}
const emptyRow = (): IntakeRow => ({ wine: null, qty: '1', condition: '', value: '' });

function WineFinder(p: { onPick: (w: NonNullable<IntakeRow['wine']>) => void }) {
  const { t } = useI18n();
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<NonNullable<IntakeRow['wine']>[]>([]);
  useEffect(() => {
    if (q.trim().length < 2) return setHits([]);
    const id = setTimeout(() => {
      void api<NonNullable<IntakeRow['wine']>[]>('/custody/wines' + qs({ q })).then(setHits, () =>
        setHits([]),
      );
    }, 250);
    return () => clearTimeout(id);
  }, [q]);
  return (
    <div className="stack" style={{ gap: 4 }}>
      <input
        className="input"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder={t('custody.findWine')}
      />
      {hits.length > 0 && (
        <div className="rackbox stack" style={{ gap: 2, maxHeight: 180, overflowY: 'auto' }}>
          {hits.map((h) => (
            <button
              key={h.wineNo}
              type="button"
              className="btn ghost sm"
              style={{ justifyContent: 'flex-start' }}
              onClick={() => (p.onPick(h), setQ(''), setHits([]))}
            >
              <span className="code">{h.wineNo}</span>&nbsp;{wineLine(h)}
            </button>
          ))}
        </div>
      )}
      {q.trim().length >= 2 && hits.length === 0 && (
        <span className="muted small">
          {t('custody.noWine')} <Link to="/wines/new">{t('custody.newWine')}</Link>
        </span>
      )}
    </div>
  );
}

export function IntakeDialog(p: {
  customer?: { customerNo: string; name: string };
  onClose: () => void;
  onDone: (customerNo: string) => void;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const { data: filters } = useFilters();
  const customers = useApi<{ customerNo: string; name: string }[]>(p.customer ? null : '/customers');
  const [customerNo, setCustomerNo] = useState(p.customer?.customerNo ?? '');
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [rows, setRows] = useState<IntakeRow[]>([emptyRow()]);
  const [dest, setDest] = useState<DestValue>(emptyDest());
  const [note, setNote] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [cur, setCur] = useState('TWD');
  useEffect(() => {
    void api<{ currency: string }>('/dashboard').then(
      (d) => setCur(d.currency),
      () => {},
    );
  }, []);
  const setRow = (i: number, patch: Partial<IntakeRow>) =>
    setRows(rows.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  const ready =
    customerNo && rows.every((r) => r.wine && Number(r.qty) > 0) && (dest.rackId || dest.caseNo.trim());
  const save = async () => {
    setErr(null);
    setBusy(true);
    try {
      const r = await api<{ docNo: string }>('/custody/intake', {
        body: {
          customerNo,
          date,
          note: note.trim() || null,
          items: rows.map((r) => ({
            wineNo: r.wine!.wineNo,
            qty: Number(r.qty),
            dest: destBody(dest),
            condition: r.condition.trim() || null,
            declaredValue: r.value.trim() ? toMinor(r.value, cur) : null,
          })),
        },
      });
      toast(t('custody.intakeDone', { no: r.docNo }));
      window.open('/print/custody/' + r.docNo, '_blank');
      p.onDone(customerNo);
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={t('custody.intake') + (p.customer ? ` — ${p.customer.name}` : '')}
      onClose={p.onClose}
      footer={
        <>
          <button className="btn" onClick={p.onClose}>
            {t('cancel')}
          </button>
          <button className="btn primary" disabled={!ready || busy} onClick={save}>
            {t('custody.intakeSave')}
          </button>
        </>
      }
    >
      <p className="muted small">{t('custody.intakeHint')}</p>
      <div className="grid g2">
        {!p.customer && (
          <Field label={`${t('cu.name')} *`}>
            <select className="input" value={customerNo} onChange={(e) => setCustomerNo(e.target.value)}>
              <option value="">—</option>
              {customers.data?.map((c) => (
                <option key={c.customerNo} value={c.customerNo}>
                  {c.customerNo} {c.name}
                </option>
              ))}
            </select>
          </Field>
        )}
        <Field label={t('custody.date')}>
          <input className="input" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
      </div>
      {rows.map((r, i) => (
        <div key={i} className="rackbox stack" style={{ gap: 6 }}>
          {r.wine ? (
            <div className="row between">
              <b>
                <span className="code">{r.wine.wineNo}</span> {wineLine(r.wine)}
              </b>
              <button className="btn ghost sm" onClick={() => setRow(i, { wine: null })}>
                {t('custody.change')}
              </button>
            </div>
          ) : (
            <WineFinder onPick={(w) => setRow(i, { wine: w })} />
          )}
          <div className="grid g3">
            <Field label={t('custody.qty')}>
              <input
                className="input"
                type="number"
                min={1}
                value={r.qty}
                onChange={(e) => setRow(i, { qty: e.target.value })}
              />
            </Field>
            <Field label={t('custody.valuePerBottle')} hint={t('custody.valueHint')}>
              <input
                className="input"
                inputMode="decimal"
                value={r.value}
                onChange={(e) => setRow(i, { value: e.target.value.replace(/[^\d.]/g, '') })}
              />
            </Field>
            <Field label={t('custody.condition')}>
              <input
                className="input"
                value={r.condition}
                onChange={(e) => setRow(i, { condition: e.target.value })}
                placeholder={t('custody.conditionHint')}
              />
            </Field>
          </div>
          {rows.length > 1 && (
            <button
              className="btn ghost sm"
              style={{ alignSelf: 'flex-end' }}
              onClick={() => setRows(rows.filter((_, k) => k !== i))}
            >
              {t('custody.remove')}
            </button>
          )}
        </div>
      ))}
      <button className="btn sm" onClick={() => setRows([...rows, emptyRow()])}>
        ＋ {t('custody.addWine')}
      </button>
      <h3>{t('custody.whereTo')}</h3>
      <DestPicker value={dest} onChange={setDest} filters={filters} />
      <Field label={t('f.note')}>
        <input className="input" value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <ErrorBox error={err} />
    </Dialog>
  );
}

// ------------------------------------------------------------------ release

function ReleaseDialog(p: {
  customer: { customerNo: string; name: string };
  stored: StoredWine[];
  unpaid: number;
  currency: string;
  requestId?: number;
  preset?: { wineNo: string; qty: number }[];
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const { can, sees } = useSession();
  const [kind, setKind] = useState<'pickup' | 'delivery' | 'buyback'>('pickup');
  const [by, setBy] = useState<'qty' | 'scan'>('qty');
  const [qty, setQty] = useState<Record<string, string>>(
    Object.fromEntries((p.preset ?? []).map((i) => [i.wineNo, String(i.qty)])),
  );
  const [codes, setCodes] = useState('');
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [note, setNote] = useState('');
  const [unitCost, setUnitCost] = useState('');
  const [override, setOverride] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const items = Object.entries(qty)
    .map(([wineNo, q]) => ({ wineNo, qty: Number(q) }))
    .filter((i) => i.qty > 0);
  const ready = by === 'qty' ? items.length > 0 : splitCodes(codes).length > 0;
  const save = async () => {
    setErr(null);
    try {
      const r = await api<{ docNo: string }>('/custody/release', {
        body: {
          customerNo: p.customer.customerNo,
          kind,
          ...(by === 'qty' ? { items } : { bottleNos: splitCodes(codes) }),
          date,
          note: note.trim() || null,
          requestId: p.requestId ?? null,
          unitCost: kind === 'buyback' && unitCost.trim() ? toMinor(unitCost, p.currency) : null,
          override,
        },
      });
      toast(t('custody.releaseDone', { no: r.docNo }));
      window.open('/print/custody/' + r.docNo, '_blank');
      p.onDone();
    } catch (e) {
      setErr(e);
    }
  };
  const kinds = [
    { value: 'pickup' as const, label: t('custody.src.pickup') },
    { value: 'delivery' as const, label: t('custody.src.delivery') },
    ...(can('inventory', 'create') ? [{ value: 'buyback' as const, label: t('custody.src.buyback') }] : []),
  ];
  return (
    <Dialog
      title={`${t('custody.release')} — ${p.customer.name}`}
      onClose={p.onClose}
      footer={
        <>
          <button className="btn" onClick={p.onClose}>
            {t('cancel')}
          </button>
          <button className="btn primary" disabled={!ready} onClick={save}>
            {t('custody.releaseSave')}
          </button>
        </>
      }
    >
      <Seg value={kind} onChange={setKind} options={kinds} />
      {kind === 'buyback' && <p className="muted small">{t('custody.buybackHint')}</p>}
      <div className="grid g2">
        <Field label={t('custody.date')}>
          <input className="input" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        {kind === 'buyback' && sees('seeCost') && (
          <Field label={t('custody.buybackCost')}>
            <input
              className="input"
              inputMode="decimal"
              value={unitCost}
              onChange={(e) => setUnitCost(e.target.value.replace(/[^\d.]/g, ''))}
            />
          </Field>
        )}
      </div>
      <Seg
        value={by}
        onChange={setBy}
        options={[
          { value: 'qty', label: t('custody.byQty') },
          { value: 'scan', label: t('custody.byScan') },
        ]}
      />
      {by === 'qty' ? (
        <table className="t small">
          <tbody>
            {p.stored.map((w) => (
              <tr key={w.wineNo}>
                <td>
                  <span className="code">{w.wineNo}</span> {wineLine(w)}
                </td>
                <td className="muted">{t('custody.ofN', { n: w.qty })}</td>
                <td style={{ width: 90 }}>
                  <input
                    className="input"
                    type="number"
                    min={0}
                    max={w.qty}
                    value={qty[w.wineNo] ?? ''}
                    onChange={(e) => setQty({ ...qty, [w.wineNo]: e.target.value })}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <Field label={t('custody.scanHint')}>
          <textarea
            className="input mono"
            rows={4}
            value={codes}
            onChange={(e) => setCodes(e.target.value)}
            autoFocus
          />
        </Field>
      )}
      <Field label={t('f.note')}>
        <input className="input" value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      {p.unpaid > 0 && kind !== 'buyback' && can('storage', 'charges') && (
        <label className="check">
          <input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} />
          {t('custody.override', { n: p.unpaid })}
        </label>
      )}
      <ErrorBox error={err} />
    </Dialog>
  );
}

// ------------------------------------------------------------------ requests from the portal

function RequestList(p: {
  requests: Request[];
  onChanged: () => void;
  onFulfil?: (r: Request) => void;
  showCustomer?: boolean;
}) {
  const { t } = useI18n();
  const nav = useNavigate();
  const { can } = useSession();
  const [err, setErr] = useState<unknown>(null);
  const decline = async (r: Request) => {
    const reason = window.prompt(t('custody.declineReason'));
    if (!reason?.trim()) return;
    try {
      await api(`/custody/requests/${r.id}/decline`, { body: { reason } });
      p.onChanged();
    } catch (e) {
      setErr(e);
    }
  };
  return (
    <div className="card">
      <h2>{t('custody.requests')}</h2>
      <p className="muted small">{t('custody.requestsHint')}</p>
      <table className="t small">
        <tbody>
          {p.requests.map((r) => (
            <tr key={r.id}>
              <td>{r.createdAt.slice(0, 10)}</td>
              {p.showCustomer && (
                <td>
                  <Link to={'/custody/' + r.customerNo}>{r.name}</Link>
                </td>
              )}
              <td>
                <span className="tag gold">{t(`custody.src.${r.kind}`)}</span>
                {r.wantedDate ? ` · ${r.wantedDate}` : ''}
              </td>
              <td>{r.items.map((i) => `${i.qty} × ${i.name ? wineLine(i) : i.wineNo}`).join(' · ')}</td>
              <td className="muted">{[r.address, r.note].filter(Boolean).join(' · ')}</td>
              <td className="row" style={{ justifyContent: 'flex-end' }}>
                {r.status === 'new' && can('storage', 'manage') && (
                  <>
                    <button className="btn sm" onClick={() => decline(r)}>
                      {t('custody.decline')}
                    </button>
                    <button
                      className="btn sm primary"
                      onClick={() => (p.onFulfil ? p.onFulfil(r) : nav('/custody/' + r.customerNo))}
                    >
                      {t('custody.fulfil')}
                    </button>
                  </>
                )}
                {r.status !== 'new' && <span className="tag">{t(`custody.req.${r.status}`)}</span>}
              </td>
            </tr>
          ))}
          {!p.requests.length && (
            <tr>
              <td className="muted">{t('custody.noRequests')}</td>
            </tr>
          )}
        </tbody>
      </table>
      <ErrorBox error={err} />
    </div>
  );
}

// ------------------------------------------------------------------ charges

function PlanForm(p: {
  plan: Plan;
  currency: string;
  allowDefault?: boolean;
  onSave: (plan: Omit<Plan, 'isDefault'> | null) => Promise<void>;
}) {
  const { t } = useI18n();
  const [useDefault, setUseDefault] = useState(p.plan.isDefault && !!p.allowDefault);
  const [f, setF] = useState({
    basis: p.plan.basis,
    rate: minorToInput(p.plan.rate, p.currency),
    slots: String(p.plan.slots || ''),
    freeMonthsBought: String(p.plan.freeMonthsBought || ''),
    freeMonthsBrought: String(p.plan.freeMonthsBrought || ''),
    billing: p.plan.billing,
    note: p.plan.note ?? '',
  });
  const [err, setErr] = useState<unknown>(null);
  const set = (k: keyof typeof f, v: string) => setF({ ...f, [k]: v });
  const save = async () => {
    setErr(null);
    try {
      await p.onSave(
        useDefault
          ? null
          : {
              basis: f.basis,
              rate: toMinor(f.rate || '0', p.currency) ?? 0,
              slots: Number(f.slots || 0),
              freeMonthsBought: Number(f.freeMonthsBought || 0),
              freeMonthsBrought: Number(f.freeMonthsBrought || 0),
              billing: f.billing,
              note: f.note.trim() || null,
            },
      );
    } catch (e) {
      setErr(e);
    }
  };
  const rateLabel = t(`custody.rate.${f.basis}`);
  return (
    <div className="stack">
      {p.allowDefault && (
        <label className="check">
          <input type="checkbox" checked={useDefault} onChange={(e) => setUseDefault(e.target.checked)} />
          {t('custody.useDefault')}
        </label>
      )}
      {!useDefault && (
        <>
          <Field label={t('custody.basis')}>
            <select className="input" value={f.basis} onChange={(e) => set('basis', e.target.value)}>
              {(['none', 'bottle', 'case', 'slot', 'flat'] as const).map((b) => (
                <option key={b} value={b}>
                  {t(`custody.basis.${b}`)}
                </option>
              ))}
            </select>
          </Field>
          {f.basis !== 'none' && (
            <>
              <div className="grid g2">
                <Field label={rateLabel}>
                  <input
                    className="input"
                    inputMode="decimal"
                    value={f.rate}
                    onChange={(e) => set('rate', e.target.value.replace(/[^\d.]/g, ''))}
                  />
                </Field>
                {f.basis === 'slot' && (
                  <Field label={t('custody.slots')}>
                    <input
                      className="input"
                      type="number"
                      min={1}
                      value={f.slots}
                      onChange={(e) => set('slots', e.target.value)}
                    />
                  </Field>
                )}
                <Field label={t('custody.billing')}>
                  <select
                    className="input"
                    value={f.billing}
                    onChange={(e) => set('billing', e.target.value)}
                  >
                    {(['monthly', 'quarterly', 'yearly'] as const).map((b) => (
                      <option key={b} value={b}>
                        {t(`custody.billing.${b}`)}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              {(f.basis === 'bottle' || f.basis === 'case') && (
                <div className="grid g2">
                  <Field label={t('custody.freeBought')} hint={t('custody.freeHint')}>
                    <input
                      className="input"
                      type="number"
                      min={0}
                      value={f.freeMonthsBought}
                      onChange={(e) => set('freeMonthsBought', e.target.value)}
                    />
                  </Field>
                  <Field label={t('custody.freeBrought')}>
                    <input
                      className="input"
                      type="number"
                      min={0}
                      value={f.freeMonthsBrought}
                      onChange={(e) => set('freeMonthsBrought', e.target.value)}
                    />
                  </Field>
                </div>
              )}
              <p className="muted small">{t(`custody.basisHint.${f.basis}`)}</p>
            </>
          )}
        </>
      )}
      <ErrorBox error={err} />
      <button className="btn primary" style={{ alignSelf: 'flex-start' }} onClick={save}>
        {t('save')}
      </button>
    </div>
  );
}

function planSummary(
  t: (k: string, v?: Record<string, string | number>) => string,
  plan: Plan,
  cur: string,
  lang: 'zh-TW' | 'en',
) {
  if (plan.basis === 'none') return t('custody.basis.none');
  return `${t(`custody.basis.${plan.basis}`)} · ${fmtMoney(plan.rate, cur, lang)}${plan.basis === 'slot' ? ` × ${plan.slots}` : ''} · ${t(`custody.billing.${plan.billing}`)}`;
}

function CustomerPlanCard(p: { customerNo: string; plan: Plan; currency: string; onSaved: () => void }) {
  const { t, lang } = useI18n();
  const toast = useToast();
  const [edit, setEdit] = useState(false);
  return (
    <div className="card">
      <div className="row between">
        <h2 style={{ margin: 0 }}>{t('custody.plan')}</h2>
        <button className="btn sm" onClick={() => setEdit(!edit)}>
          {edit ? t('cancel') : t('edit')}
        </button>
      </div>
      {!edit ? (
        <p>
          {planSummary(t, p.plan, p.currency, lang)}
          {p.plan.isDefault && <span className="tag">{t('custody.defaultTag')}</span>}
        </p>
      ) : (
        <PlanForm
          plan={p.plan}
          currency={p.currency}
          allowDefault
          onSave={async (plan) => {
            await api(`/custody/customers/${p.customerNo}/plan`, { method: 'PATCH', body: { plan } });
            toast(t('saved'));
            setEdit(false);
            p.onSaved();
          }}
        />
      )}
    </div>
  );
}

function DefaultPlanCard(p: { currency: string }) {
  const { t } = useI18n();
  const toast = useToast();
  const { data, reload } = useApi<{ plan: Plan; settings: { blockUnpaid: boolean } }>('/custody/plan');
  if (!data) return <div className="muted">{t('loading')}</div>;
  return (
    <div className="grid g2" style={{ alignItems: 'start' }}>
      <div className="card">
        <h2>{t('custody.defaultPlan')}</h2>
        <p className="muted small">{t('custody.defaultPlanHint')}</p>
        <PlanForm
          plan={data.plan}
          currency={p.currency}
          onSave={async (plan) => {
            await api('/custody/plan', { method: 'PATCH', body: plan });
            toast(t('saved'));
            reload();
          }}
        />
      </div>
      <div className="card">
        <h2>{t('custody.rules')}</h2>
        <label className="check">
          <input
            type="checkbox"
            checked={data.settings.blockUnpaid}
            onChange={async (e) => {
              await api('/custody/settings', { method: 'PATCH', body: { blockUnpaid: e.target.checked } });
              toast(t('saved'));
              reload();
            }}
          />
          {t('custody.blockUnpaid')}
        </label>
        <p className="muted small">{t('custody.blockUnpaidHint')}</p>
      </div>
    </div>
  );
}

function StatementTable(p: { rows: Statement[]; onChanged: () => void; hideCustomer?: boolean }) {
  const { t } = useI18n();
  const f = useFmt();
  const [err, setErr] = useState<unknown>(null);
  const setStatus = async (s: Statement, status: 'paid' | 'unpaid' | 'void') => {
    const note =
      status === 'void'
        ? window.prompt(t('custody.voidReason'))
        : status === 'paid'
          ? (window.prompt(t('custody.paidNote')) ?? undefined)
          : undefined;
    if (status === 'void' && !note?.trim()) return;
    try {
      await api(`/custody/statements/${s.statementNo}/status`, { body: { status, note: note ?? null } });
      p.onChanged();
    } catch (e) {
      setErr(e);
    }
  };
  return (
    <>
      <table className="t small">
        <thead>
          <tr>
            <th>{t('custody.statementNo')}</th>
            {!p.hideCustomer && <th>{t('cu.name')}</th>}
            <th>{t('custody.period')}</th>
            <th className="num">{t('custody.amount')}</th>
            <th>{t('custody.status')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {p.rows.map((s) => (
            <tr key={s.statementNo} style={s.status === 'void' ? { opacity: 0.5 } : undefined}>
              <td className="code" style={{ whiteSpace: 'nowrap' }}>
                <a href={'/print/statement/' + s.statementNo} target="_blank" rel="noreferrer">
                  {s.statementNo}
                </a>
              </td>
              {!p.hideCustomer && (
                <td>
                  <Link to={'/custody/' + s.customerNo}>{s.name}</Link>
                </td>
              )}
              <td>
                {s.periodStart} – {s.periodEnd}
              </td>
              <td className="num">{f.money(s.amount, s.currency)}</td>
              <td>
                <span className={'tag ' + (s.status === 'paid' ? 'ok' : s.status === 'unpaid' ? 'warn' : '')}>
                  {t(`custody.st.${s.status}`)}
                </span>
                {s.paidAt ? ` ${s.paidAt}` : ''}
              </td>
              <td className="row" style={{ justifyContent: 'flex-end' }}>
                {s.status === 'unpaid' && (
                  <button className="btn sm" onClick={() => setStatus(s, 'paid')}>
                    {t('custody.markPaid')}
                  </button>
                )}
                {s.status === 'paid' && (
                  <button className="btn sm ghost" onClick={() => setStatus(s, 'unpaid')}>
                    {t('custody.markUnpaid')}
                  </button>
                )}
                {s.status !== 'void' && (
                  <button className="btn sm ghost" onClick={() => setStatus(s, 'void')}>
                    {t('custody.void')}
                  </button>
                )}
              </td>
            </tr>
          ))}
          {!p.rows.length && (
            <tr>
              <td colSpan={6} className="muted">
                {t('custody.noStatements')}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <ErrorBox error={err} />
    </>
  );
}

function StatementsTab(p: { currency: string }) {
  const { t } = useI18n();
  const f = useFmt();
  const toast = useToast();
  const [status, setStatus] = useState<'' | 'unpaid' | 'paid' | 'void'>('unpaid');
  const { data, reload } = useApi<Statement[]>('/custody/statements' + qs({ status }));
  const periods = useApi<Record<Billing, { start: string; end: string }>>('/custody/periods');
  const [cycle, setCycle] = useState<Billing>('monthly');
  const [range, setRange] = useState<{ start: string; end: string } | null>(null);
  const [preview, setPreview] = useState<
    | { customerNo: string; name: string; amount: number; statementNo: string | null; skipped?: string }[]
    | null
  >(null);
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => {
    if (periods.data) setRange(periods.data[cycle]);
  }, [periods.data, cycle]);
  const run = async (dryRun: boolean) => {
    if (!range) return;
    setErr(null);
    try {
      const r = await api<NonNullable<typeof preview>>('/custody/statements', { body: { ...range, dryRun } });
      if (dryRun) setPreview(r);
      else {
        toast(t('custody.statementsMade', { n: r.filter((x) => x.statementNo && !x.skipped).length }));
        setPreview(null);
        reload();
      }
    } catch (e) {
      setErr(e);
    }
  };
  return (
    <div className="stack">
      <div className="card">
        <h2>{t('custody.makeStatements')}</h2>
        <p className="muted small">{t('custody.makeStatementsHint')}</p>
        <div className="row" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <Seg
            value={cycle}
            onChange={setCycle}
            options={(['monthly', 'quarterly', 'yearly'] as const).map((b) => ({
              value: b,
              label: t(`custody.billing.${b}`),
            }))}
          />
          <Field label={t('custody.from')}>
            <input
              className="input"
              type="date"
              value={range?.start ?? ''}
              onChange={(e) => range && setRange({ ...range, start: e.target.value })}
            />
          </Field>
          <Field label={t('custody.to')}>
            <input
              className="input"
              type="date"
              value={range?.end ?? ''}
              onChange={(e) => range && setRange({ ...range, end: e.target.value })}
            />
          </Field>
          <button className="btn" onClick={() => run(true)}>
            {t('custody.preview')}
          </button>
        </div>
        {preview && (
          <>
            <table className="t small">
              <tbody>
                {preview.map((r) => (
                  <tr key={r.customerNo}>
                    <td>{r.name}</td>
                    <td className="num">{f.money(r.amount, p.currency)}</td>
                    <td className="muted">{r.skipped ? t(`custody.skip.${r.skipped}`) : ''}</td>
                  </tr>
                ))}
                {!preview.length && (
                  <tr>
                    <td className="muted">{t('custody.nothingToBill')}</td>
                  </tr>
                )}
              </tbody>
            </table>
            {preview.some((r) => !r.skipped) && (
              <button className="btn primary" onClick={() => run(false)}>
                {t('custody.createStatements')}
              </button>
            )}
          </>
        )}
        <ErrorBox error={err} />
      </div>
      <div className="card">
        <div className="row between">
          <h2 style={{ margin: 0 }}>{t('custody.statements')}</h2>
          <Seg
            value={status}
            onChange={setStatus}
            options={[
              { value: 'unpaid' as const, label: t('custody.st.unpaid') },
              { value: 'paid' as const, label: t('custody.st.paid') },
              { value: 'void' as const, label: t('custody.st.void') },
              { value: '' as const, label: t('all') },
            ]}
          />
        </div>
        <StatementTable rows={data ?? []} onChanged={reload} />
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ printable receipt and statement

interface Company {
  name: string;
  nameEn: string;
  phone: string;
  email: string;
  address: string;
  addressEn: string;
  taxId: string;
  bank: string;
}
function DocHead(p: { co: Company; lang: 'zh-TW' | 'en'; title: string; no: string }) {
  const t = (k: string) => translate(p.lang, k);
  const co = p.co;
  return (
    <div className="hd">
      <div>
        <div className="big">{p.lang === 'en' ? co.nameEn || co.name : co.name}</div>
        <div className="sub">
          {[
            p.lang === 'en' ? co.addressEn || co.address : co.address,
            co.phone && `${t('doc.tel')} ${co.phone}`,
            co.email,
            co.taxId && `${t('doc.taxId')} ${co.taxId}`,
          ]
            .filter(Boolean)
            .join(' · ')}
        </div>
      </div>
      <div style={{ textAlign: 'right' }}>
        <div className="big">{p.title}</div>
        <div>{p.no}</div>
      </div>
    </div>
  );
}
function PrintBar() {
  const { t } = useI18n();
  return (
    <div className="no-print row card" style={{ marginBottom: 16, justifyContent: 'space-between' }}>
      <span>{t('doc.savePdfHint')}</span>
      <div className="row">
        <button className="btn" onClick={() => window.close()}>
          {t('close')}
        </button>
        <button className="btn primary" onClick={() => window.print()}>
          {t('doc.printNow')}
        </button>
      </div>
    </div>
  );
}

export function PrintCustodyDocPage() {
  const { no = '' } = useParams();
  const { lang } = useI18n();
  const [d, setD] = useState<{
    docNo: string;
    kind: 'intake' | 'release';
    source: string;
    at: string;
    note: string | null;
    orderNo: string | null;
    customer: { customerNo: string; name: string };
    bottles: {
      bottleNo: string;
      wineNo: string;
      winery: string;
      name: string;
      vintage: string;
      volumeMl: number;
      declaredValue: number | null;
      condition: string | null;
      location: string | null;
    }[];
  } | null>(null);
  const [co, setCo] = useState<Company | null>(null);
  const [cur, setCur] = useState('TWD');
  useEffect(() => {
    void Promise.all([
      api<typeof d>('/custody/docs/' + no),
      api<Company>('/settings/company'),
      api<{ currency: string }>('/dashboard'),
    ]).then(([x, c, dash]) => {
      setD(x);
      setCo(c);
      setCur(dash.currency);
      setTimeout(() => window.print(), 700);
    });
  }, [no]);
  if (!d || !co) return <div className="page muted">…</div>;
  const t = (k: string, v?: Record<string, string | number>) => translate(lang, k, v);
  const total = d.bottles.reduce((n, b) => n + (b.declaredValue ?? 0), 0);
  return (
    <div className="doc">
      <PrintBar />
      <DocHead
        co={co}
        lang={lang}
        no={d.docNo}
        title={t(d.kind === 'intake' ? 'custody.doc.intake' : 'custody.doc.release')}
      />
      <div className="meta">
        <div>
          <span className="sub">{t('doc.customer')}</span>
          <div>
            <b>{d.customer.name}</b> · {d.customer.customerNo}
          </div>
        </div>
        <div>
          <span className="sub">{t('custody.date')}</span>
          <div>{d.at}</div>
        </div>
        <div>
          <span className="sub">{t('custody.kind')}</span>
          <div>
            {t(`custody.src.${d.source}`)}
            {d.orderNo ? ` · ${d.orderNo}` : ''}
          </div>
        </div>
      </div>
      <table>
        <thead>
          <tr>
            <th>{t('custody.bottleNo')}</th>
            <th>{t('custody.wine')}</th>
            <th>{t('custody.condition')}</th>
            <th style={{ textAlign: 'right' }}>{t('custody.declared')}</th>
          </tr>
        </thead>
        <tbody>
          {d.bottles.map((b) => (
            <tr key={b.bottleNo}>
              <td>{b.bottleNo}</td>
              <td>
                {wineLine(b)} {b.volumeMl !== 750 ? `${b.volumeMl} ml` : ''}
              </td>
              <td>{b.condition ?? ''}</td>
              <td style={{ textAlign: 'right' }}>
                {b.declaredValue != null ? fmtMoney(b.declaredValue, cur, lang) : ''}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={3}>{t('custody.bottlesN', { n: d.bottles.length })}</td>
            <td style={{ textAlign: 'right' }}>{total ? fmtMoney(total, cur, lang) : ''}</td>
          </tr>
        </tfoot>
      </table>
      {d.note && <p>{d.note}</p>}
      <p className="sub">{t(d.kind === 'intake' ? 'custody.doc.intakeTerms' : 'custody.doc.releaseTerms')}</p>
      <div className="row" style={{ marginTop: 48, justifyContent: 'space-between' }}>
        <div className="sign">{t('custody.doc.signCustomer')}</div>
        <div className="sign">{t('custody.doc.signShop')}</div>
      </div>
    </div>
  );
}

export function PrintStatementPage() {
  const { no = '' } = useParams();
  const { lang } = useI18n();
  const [s, setS] = useState<Statement | null>(null);
  const [co, setCo] = useState<Company | null>(null);
  useEffect(() => {
    void Promise.all([api<Statement>('/custody/statements/' + no), api<Company>('/settings/company')]).then(
      ([x, c]) => {
        setS(x);
        setCo(c);
        setTimeout(() => window.print(), 700);
      },
    );
  }, [no]);
  if (!s || !co) return <div className="page muted">…</div>;
  const t = (k: string, v?: Record<string, string | number>) => translate(lang, k, v);
  const m = (v: number) => fmtMoney(v, s.currency, lang);
  return (
    <div className="doc">
      <PrintBar />
      <DocHead co={co} lang={lang} no={s.statementNo} title={t('custody.doc.statement')} />
      <div className="meta">
        <div>
          <span className="sub">{t('doc.customer')}</span>
          <div>
            <b>{s.name}</b> · {s.customerNo}
          </div>
        </div>
        <div>
          <span className="sub">{t('custody.period')}</span>
          <div>
            {s.periodStart} – {s.periodEnd}
          </div>
        </div>
        <div>
          <span className="sub">{t('custody.status')}</span>
          <div>{t(`custody.st.${s.status}`)}</div>
        </div>
      </div>
      <table>
        <thead>
          <tr>
            <th>{t('custody.charge')}</th>
            <th style={{ textAlign: 'right' }}>{t('custody.quantity')}</th>
            <th style={{ textAlign: 'right' }}>{t('custody.rateCol')}</th>
            <th style={{ textAlign: 'right' }}>{t('custody.amount')}</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>{t(`custody.basis.${s.basis}`)}</td>
            <td style={{ textAlign: 'right' }}>
              {s.quantity} {t(`custody.unit.${s.basis}`)}
            </td>
            <td style={{ textAlign: 'right' }}>{m(s.rate)}</td>
            <td style={{ textAlign: 'right' }}>{m(s.amount)}</td>
          </tr>
          {(s.basis === 'bottle' || s.basis === 'case') &&
            s.detail.map((d) => (
              <tr key={d.wineNo} className="sub">
                <td style={{ paddingLeft: 16 }}>
                  {d.name} {d.vintage}
                </td>
                <td style={{ textAlign: 'right' }}>{t('custody.bottleDays', { n: d.bottleDays })}</td>
                <td />
                <td />
              </tr>
            ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={3}>
              <b>{t('custody.total')}</b>
            </td>
            <td style={{ textAlign: 'right' }}>
              <b>{m(s.amount)}</b>
            </td>
          </tr>
        </tfoot>
      </table>
      <p className="sub">{t(`custody.doc.statementNote.${s.basis}`)}</p>
      {co.bank && (
        <p>
          {t('co.bank')}: {co.bank}
        </p>
      )}
    </div>
  );
}

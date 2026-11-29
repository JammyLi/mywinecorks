/**
 * 查價助手 — the Wine-Searcher price helper, ported from MyWines v0.1.8 (src/pages/Prices.jsx).
 *
 * 1. "Open Wine-Searcher" opens the wine's search page in one reused, named window.
 * 2. On that page the user clicks the "查價助手" bookmark: it reads the price and address of that
 *    one page and opens /price/return, which hands them back here over a BroadcastChannel. That tab
 *    then stays as the "price tab": the next wine opens in it instead of in a new tab.
 * The user's own browser and Wine-Searcher sign-in do the looking; the server only counts lookups.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { bookmarkletCode, toMinor } from '@mwc/shared';
import { Dialog, Field, useI18n, useToast } from '@mwc/ui';
import { api, ApiError } from '../api.ts';
import { useApi, useFmt } from '../hooks.ts';
import { useSession } from '../session.tsx';
import { ErrorBox, useTypeName } from '../inv.tsx';

const CHANNEL = 'mwc-price';
const STORE_KEY = 'mwc-price';

interface Quota {
  hour: number;
  day: number;
  perHour: number;
  perDay: number;
  minWait: number;
  maxWait: number;
  waitMs: number;
}
interface Item {
  wineNo: string;
  winery: string;
  name: string;
  vintage: string;
  volumeMl: number;
  typeCode: string | null;
  qty: number;
  price: number | null;
  priceDate: string | null;
  url: string;
  doneToday: boolean;
}
interface Queue {
  currency: string;
  site: string;
  urlTemplate: string;
  cases: number;
  quota: Quota;
  items: Item[];
}
type Msg = { type?: string; price?: string | null; url?: string | null };

/** The draggable "查價助手" bookmark button. */
export function BookmarkButton({ currency }: { currency: string }) {
  const { t } = useI18n();
  const toast = useToast();
  const ref = useRef<HTMLAnchorElement>(null);
  const href = bookmarkletCode(location.origin, currency, t('pl.prompt', { cur: currency }));
  // React refuses javascript: links in JSX, so the address is set on the element directly.
  useEffect(() => ref.current?.setAttribute('href', href), [href]);
  return (
    <a
      ref={ref}
      className="btn"
      style={{ alignSelf: 'flex-start', cursor: 'grab' }}
      onClick={(e) => {
        e.preventDefault();
        toast(t('pl.dragOnly'));
      }}
    >
      🔖 {t('pl.bookmarkName')}
    </a>
  );
}

let wsWin: Window | null = null; // the Wine-Searcher window opened last

const digits = (v: string, cur: string) =>
  cur === 'TWD' || cur === 'JPY' ? v.replace(/[^\d]/g, '') : v.replace(/[^\d.]/g, '');
const pctOf = (from: number | null, toMinorV: number | null) =>
  from && toMinorV ? Math.round(((toMinorV - from) / from) * 1000) / 10 : null;

export function PriceHelperPage() {
  const { t } = useI18n();
  const f = useFmt();
  const toast = useToast();
  const nav = useNavigate();
  const typeName = useTypeName();
  const [sp] = useSearchParams();
  const qs = sp.toString();
  const listId = sp.get('list');
  const back = listId ? `/lists/${listId}` : '/prices';
  const { data: list } = useApi<{ list: { name: string } }>(listId ? `/lists/${listId}` : null);

  const [data, setData] = useState<Queue | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [key, setKey] = useState<string | null>(null); // progress is kept per list + its contents
  const [idx, setIdx] = useState(0);
  const [done, setDone] = useState<Record<string, 'saved' | 'skipped'>>({});
  const [quota, setQuota] = useState<Quota | null>(null);
  const [opened, setOpened] = useState<{ lookupId: number; url: string; wineNo: string } | null>(null);
  const [price, setPrice] = useState('');
  const [url, setUrl] = useState('');
  const [fromBookmark, setFromBookmark] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [waitUntil, setWaitUntil] = useState(0);
  const [confirmBig, setConfirmBig] = useState(false);
  const chRef = useRef<BroadcastChannel | null>(null);
  const aliveRef = useRef(0);
  const priceRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api<Queue>('/price-helper/queue' + (qs ? '?' + qs : ''))
      .then((d) => {
        let h = 0;
        for (const ch of d.items.map((w) => w.wineNo).join(',')) h = (h * 31 + ch.charCodeAt(0)) | 0;
        const k = `mwc-helper:${qs}:${d.items.length}:${h}`;
        let saved: Record<string, 'saved' | 'skipped'> = {};
        try {
          saved = JSON.parse(localStorage.getItem(k + ':done') || '{}');
          setIdx(Math.min(Number(localStorage.getItem(k) || 0), d.items.length));
        } catch {
          /* storage not available */
        }
        setDone(
          Object.fromEntries(Object.entries(saved).filter(([no]) => d.items.some((w) => w.wineNo === no))),
        );
        setKey(k);
        setData(d);
        setQuota(d.quota);
        setWaitUntil(Date.now() + d.quota.waitMs);
      })
      .catch(setErr);
  }, [qs]);
  useEffect(() => {
    const tm = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(tm);
  }, []);
  useEffect(() => {
    try {
      if (key) localStorage.setItem(key, String(idx));
    } catch {
      /* */
    }
  }, [idx, key]);
  useEffect(() => {
    try {
      if (key) localStorage.setItem(key + ':done', JSON.stringify(done));
    } catch {
      /* */
    }
  }, [done, key]);
  // the bookmark sends the price back from the Wine-Searcher page
  useEffect(() => {
    const cur = data?.currency ?? 'TWD';
    const take = (m: Msg | null) => {
      if (m?.type === 'tab-alive') {
        aliveRef.current = Date.now();
        return;
      }
      if (m?.type || !m?.price) return;
      setPrice(digits(String(m.price), cur));
      if (m.url) setUrl(m.url);
      setFromBookmark(true);
      window.focus();
      priceRef.current?.focus();
    };
    let ch: BroadcastChannel | null = null;
    try {
      ch = new BroadcastChannel(CHANNEL);
      ch.onmessage = (e) => take(e.data as Msg);
      chRef.current = ch;
    } catch {
      /* older browsers: the storage event below still works */
    }
    const onStorage = (e: StorageEvent) => {
      if (e.key === STORE_KEY && e.newValue) take(JSON.parse(e.newValue) as Msg);
    };
    window.addEventListener('storage', onStorage);
    return () => {
      ch?.close();
      window.removeEventListener('storage', onStorage);
    };
  }, [data?.currency]);

  if (err)
    return (
      <div className="page">
        <ErrorBox error={err} />
      </div>
    );
  if (!data || !quota) return <div className="page muted">{t('loading')}</div>;
  const cur = data.currency;
  const items = data.items;
  const finished = idx >= items.length;
  const item = items[Math.min(idx, items.length - 1)];
  const wait = Math.max(0, Math.ceil((waitUntil - now) / 1000));
  const limitHit =
    (quota.perHour > 0 && quota.hour >= quota.perHour) || (quota.perDay > 0 && quota.day >= quota.perDay);
  const priceMinor = price ? toMinor(price, cur) : null;
  const change = item ? pctOf(item.price, priceMinor) : null;
  const isOpen = opened?.wineNo === item?.wineNo;

  const reset = () => {
    setOpened(null);
    setPrice('');
    setUrl('');
    setFromBookmark(false);
    setConfirmBig(false);
    setErr(null);
  };
  const next = () => {
    setIdx(idx + 1);
    reset();
  };

  // Reuse one Wine-Searcher tab:
  // 1) after the bookmark was used, that tab is the "price tab" and switches to the next wine;
  // 2) otherwise the window opened last is reused (a new one only if the site isolated it).
  const open = async () => {
    setErr(null);
    const viaTab = Date.now() - aliveRef.current < 5000;
    const prev = wsWin && !wsWin.closed ? wsWin : null;
    const w = viaTab ? null : prev || window.open('about:blank', 'wine-searcher'); // open first so it is not blocked
    try {
      const r = await api<{ lookupId: number; url: string; quota: Quota }>('/price-helper/open', {
        body: { wineNo: item.wineNo },
      });
      setOpened({ lookupId: r.lookupId, url: r.url, wineNo: item.wineNo });
      setQuota(r.quota);
      setWaitUntil(Date.now() + r.quota.waitMs);
      setUrl(r.url);
      setFromBookmark(false);
      setPrice('');
      if (viaTab) {
        chRef.current?.postMessage({ type: 'nav', url: r.url });
        toast(t('pw.tabOpened'));
      } else {
        let target = w;
        try {
          if (target) target.location.href = r.url;
          else target = window.open(r.url, 'wine-searcher');
        } catch {
          target = window.open(r.url, 'wine-searcher');
        }
        wsWin = target;
        try {
          target?.focus();
        } catch {
          /* */
        }
      }
    } catch (e) {
      if (w && w !== prev) w.close();
      setErr(e);
      api<Quota>('/price-helper/quota').then((q) => {
        setQuota(q);
        setWaitUntil(Date.now() + q.waitMs);
      });
    }
  };
  const save = async (confirm = false) => {
    setErr(null);
    try {
      await api('/price-helper/save', {
        body: {
          wineNo: item.wineNo,
          price,
          url: url || null,
          lookupId: isOpen ? opened!.lookupId : null,
          confirm,
        },
      });
      toast(t('pw.saved', { name: `${item.name} ${item.vintage}`, price: f.money(priceMinor, cur) }));
      setDone({ ...done, [item.wineNo]: 'saved' });
      next();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'bigPriceChange') setConfirmBig(true);
      else setErr(e);
    }
  };
  const skip = () => {
    if (isOpen) api('/price-helper/skip', { body: { lookupId: opened!.lookupId } }).catch(() => {});
    setDone({ ...done, [item.wineNo]: 'skipped' });
    next();
  };
  const count = (k: 'saved' | 'skipped') => Object.values(done).filter((x) => x === k).length;
  const site = data.site;

  return (
    <div className="page">
      <div className="crumbs small muted">
        <Link to={back}>{listId ? (list?.list.name ?? '…') : t('pr.title')}</Link> › {t('pw.title')}
      </div>
      <div className="page-head">
        <h1>{t('pw.title')}</h1>
        <span className="sp" />
        <span className={'tag' + (quota.perHour > 0 && quota.hour >= quota.perHour ? ' warn' : '')}>
          {t('pw.hour')} {quota.hour} / {quota.perHour || '∞'}
        </span>
        <span className={'tag' + (quota.perDay > 0 && quota.day >= quota.perDay ? ' warn' : '')}>
          {t('pw.today')} {quota.day} / {quota.perDay || '∞'}
        </span>
        <button className="btn" onClick={() => nav(back)}>
          {t('pw.pause')}
        </button>
      </div>
      <p className="muted" style={{ margin: 0 }}>
        {listId
          ? t('pw.introList', { cases: data.cases, n: items.length })
          : t('pw.intro', { n: items.length })}
      </p>
      <ErrorBox error={err} />
      {!items.length ? (
        <div className="card muted">{t('pw.empty')}</div>
      ) : finished ? (
        <div className="card stack">
          <div className="alert ok">
            {t('pw.done', { n: items.length, s: count('saved'), k: count('skipped') })}
          </div>
          <div className="row">
            <button
              className="btn"
              onClick={() => {
                setIdx(0);
                setDone({});
              }}
            >
              {t('pw.again')}
            </button>
            <Link className="btn primary" to={back}>
              {t('pw.back')}
            </Link>
          </div>
        </div>
      ) : (
        <div className="grid g2" style={{ alignItems: 'start' }}>
          <div className="stack">
            <div className="card stack" style={{ gap: 6 }}>
              <div className="muted small">{t('pw.of', { i: idx + 1, n: items.length })}</div>
              <Link to={`/wines/${item.wineNo}`} style={{ fontSize: 18, fontWeight: 600 }}>
                {item.name}
              </Link>
              <span className="muted">
                {item.winery} · {item.vintage} · {typeName(item.typeCode)} · {item.volumeMl} ml ·{' '}
                {t('pw.inStock', { n: item.qty })}
              </span>
              {item.doneToday && (
                <span className="tag ok" style={{ alignSelf: 'flex-start' }}>
                  {t('pw.checkedToday')}
                </span>
              )}
            </div>
            <div className="card stack">
              <div className="row">
                <span className="tag">1</span>
                <b>{isOpen ? t('pw.step1Done', { site }) : t('pw.step1')}</b>
              </div>
              <button
                className="btn primary"
                style={{ alignSelf: 'flex-start' }}
                disabled={wait > 0 || limitHit}
                onClick={open}
              >
                {limitHit
                  ? t('pw.limit')
                  : wait > 0
                    ? t('pw.wait', { n: wait })
                    : isOpen
                      ? t('pw.reopen')
                      : t('pw.openSite', { site })}
              </button>
              <div className="muted small">
                {t('pw.waitNote', {
                  min: quota.minWait,
                  max: quota.maxWait,
                  h: quota.perHour || '∞',
                  d: quota.perDay || '∞',
                })}
              </div>
            </div>
            <div className="card stack">
              <div className="row">
                <span className="tag">2</span>
                <b>{fromBookmark ? t('pw.step2Got') : t('pw.step2')}</b>
              </div>
              <div className="grid g2">
                <div>
                  <div className="muted small">{t('pw.current')}</div>
                  <b>{f.money(item.price, cur)}</b> <span className="muted small">{item.priceDate}</span>
                </div>
                <Field label={t('pw.found', { cur, ml: item.volumeMl })}>
                  <input
                    ref={priceRef}
                    className="input"
                    inputMode="decimal"
                    value={price}
                    onChange={(e) => {
                      setPrice(digits(e.target.value, cur));
                      setFromBookmark(false);
                    }}
                    onKeyDown={(e) => e.key === 'Enter' && price && save(false)}
                  />
                </Field>
              </div>
              {change !== null && (
                <div className={Math.abs(change) > 20 ? 'alert err' : 'muted small'}>
                  {t('pw.change', { pct: (change > 0 ? '+' : '') + change })} ·{' '}
                  {Math.abs(change) > 20 ? t('pw.bigWarn') : t('pw.okChange')}
                </div>
              )}
              {url && (
                <div className="muted small" style={{ wordBreak: 'break-all' }}>
                  {t('pw.source')} {url}
                </div>
              )}
              <div className="row">
                <button className="btn primary" disabled={!price} onClick={() => save(false)}>
                  {fromBookmark ? t('pw.use') : t('pw.saveNext')}
                </button>
                <button className="btn" onClick={skip}>
                  {t('pw.skip')}
                </button>
              </div>
            </div>
          </div>
          <div className="stack">
            <div className="card stack">
              <h2 style={{ margin: 0 }}>{t('pw.how')}</h2>
              <ol className="small" style={{ paddingLeft: 18, margin: 0, display: 'grid', gap: 6 }}>
                <li>{t('pw.how1')}</li>
                <li>{t('pw.how2')}</li>
                <li>{t('pw.how3')}</li>
              </ol>
              <div className="muted small">{t('pw.noBm')}</div>
              <BookmarkButton currency={cur} />
            </div>
            <div className="card" style={{ padding: 0 }}>
              <div className="table-wrap" style={{ maxHeight: 420, overflow: 'auto' }}>
                <table className="t">
                  <tbody>
                    {items.map((w, k) => (
                      <tr
                        key={w.wineNo}
                        style={{ background: k === idx ? 'var(--hover)' : undefined, cursor: 'pointer' }}
                        onClick={() => {
                          setIdx(k);
                          reset();
                        }}
                      >
                        <td style={{ width: 80 }}>
                          {done[w.wineNo] === 'saved' ? (
                            <span className="tag ok">{t('pw.stSaved')}</span>
                          ) : done[w.wineNo] === 'skipped' ? (
                            <span className="tag">{t('pw.stSkipped')}</span>
                          ) : k === idx ? (
                            <span className="tag warn">{t('pw.stNow')}</span>
                          ) : (
                            <span className="tag">{t('pw.stTodo')}</span>
                          )}
                        </td>
                        <td>
                          {w.name}
                          <div className="sub">
                            {w.vintage} · {w.qty}
                          </div>
                        </td>
                        <td className="num">{f.money(w.price, cur)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            <div className="muted small" style={{ wordBreak: 'break-all' }}>
              {t('pw.template')} {data.urlTemplate}
            </div>
          </div>
        </div>
      )}
      {confirmBig && (
        <Dialog
          title={t('pw.bigTitle')}
          onClose={() => setConfirmBig(false)}
          footer={
            <>
              <button className="btn" onClick={() => setConfirmBig(false)}>
                {t('pw.edit')}
              </button>
              <button
                className="btn primary"
                onClick={() => {
                  setConfirmBig(false);
                  save(true);
                }}
              >
                {t('pw.confirm')}
              </button>
            </>
          }
        >
          <div>
            {item.name} {item.vintage}: {f.money(item.price, cur)} → <b>{f.money(priceMinor, cur)}</b> (
            {change}%)
          </div>
          <div className="muted small">{t('pw.bigBody')}</div>
        </Dialog>
      )}
    </div>
  );
}

/** Opened by the bookmark on the Wine-Searcher page: hands the price back, then serves as the price tab. */
export function PriceReturnPage() {
  const { t } = useI18n();
  const [sp] = useSearchParams();
  const msg = useMemo(() => ({ price: sp.get('price'), url: sp.get('url'), at: Date.now() }), [sp]);
  useEffect(() => {
    let ch: BroadcastChannel | null = null;
    try {
      ch = new BroadcastChannel(CHANNEL);
      ch.postMessage(msg);
    } catch {
      /* */
    }
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(msg));
    } catch {
      /* */
    }
    // Stay as the price tab: when the helper moves on, this tab goes to the next Wine-Searcher page.
    const beat = () => ch?.postMessage({ type: 'tab-alive' });
    beat();
    const iv = setInterval(beat, 1500);
    if (ch)
      ch.onmessage = (e) => {
        const d = e.data as { type?: string; url?: string };
        if (d?.type === 'nav' && d.url && /^https?:\/\//.test(d.url)) location.href = d.url;
      };
    return () => {
      clearInterval(iv);
      ch?.close();
    };
  }, [msg]);
  const safeUrl = msg.url && /^https?:\/\//.test(msg.url) ? msg.url : null;
  return (
    <div className="login-wrap">
      <div className="card login stack" style={{ textAlign: 'center' }}>
        <b style={{ fontSize: 18 }}>{t('pw.sent')}</b>
        <div style={{ fontSize: 28, fontWeight: 700 }}>{msg.price || '—'}</div>
        <div className="muted small">{t('pw.sentTab')}</div>
        {safeUrl && (
          <a className="small" href={safeUrl}>
            {t('pw.backWs')}
          </a>
        )}
      </div>
    </div>
  );
}

/** Settings › Price lookup. */
export function PriceLookupSettings() {
  const { t } = useI18n();
  const toast = useToast();
  const { can } = useSession();
  const { data } = useApi<Record<string, string | number>>('/price-helper/settings');
  const [v, setV] = useState<Record<string, string>>({});
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => {
    if (data)
      setV(
        Object.fromEntries(
          Object.entries(data)
            .filter(([k]) => k !== 'currency')
            .map(([k, x]) => [k, String(x)]),
        ),
      );
  }, [data]);
  if (!data) return <div className="muted">{t('loading')}</div>;
  const ro = !can('settings', 'edit');
  const NUMS = ['perHour', 'perDay', 'minWait', 'maxWait', 'staleDays'];
  const inp = (k: string, label: string, hint?: string) => (
    <Field label={label} hint={hint}>
      <input
        className="input"
        disabled={ro}
        inputMode={NUMS.includes(k) ? 'numeric' : undefined}
        value={v[k] ?? ''}
        onChange={(e) => setV({ ...v, [k]: e.target.value })}
      />
    </Field>
  );
  const save = async () => {
    setErr(null);
    try {
      await api('/price-helper/settings', {
        method: 'PATCH',
        body: Object.fromEntries(
          Object.entries(v).map(([k, x]) => [k, NUMS.includes(k) ? Math.round(Number(x) || 0) : x]),
        ),
      });
      toast(t('saved'));
    } catch (e) {
      setErr(e);
    }
  };
  return (
    <div className="card stack" style={{ maxWidth: 760 }}>
      <p className="muted" style={{ margin: 0 }}>
        {t('pl.intro')}
      </p>
      <div className="grid g2">
        {inp('site', t('pl.site'))}
        {inp('staleDays', t('pl.staleDays'))}
      </div>
      {inp('urlTemplate', t('pl.template'), t('pl.templateHint'))}
      <div className="grid g2">
        {inp('perHour', t('pl.perHour'))}
        {inp('perDay', t('pl.perDay'))}
        {inp('minWait', t('pl.minWait'))}
        {inp('maxWait', t('pl.maxWait'))}
      </div>
      <div className="muted small">{t('pl.limitsHint')}</div>
      <ErrorBox error={err} />
      {!ro && (
        <button className="btn primary" style={{ alignSelf: 'flex-start' }} onClick={save}>
          {t('save')}
        </button>
      )}
      <h2 style={{ margin: '12px 0 0' }}>{t('pl.bookmark')}</h2>
      <div className="muted small">{t('pl.bookmarkHint')}</div>
      <BookmarkButton currency={String(data.currency ?? 'TWD')} />
    </div>
  );
}

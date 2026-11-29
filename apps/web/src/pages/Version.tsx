/** Settings › Version: which version the screens and the server are (MyWines VersionInfo). */
import { useI18n } from '@mwc/ui';
import { fmtDateTime } from '../api.ts';
import {
  CLIENT_BUILD,
  CLIENT_VERSION,
  hardReload,
  isStale,
  useServerVersion,
  versionLabel,
} from '../version.ts';

export function VersionPage() {
  const { t, lang } = useI18n();
  const sv = useServerVersion();
  const stale = isStale(sv);
  const row = (label: string, value: string) => (
    <div className="row" style={{ justifyContent: 'space-between', gap: 16 }}>
      <span className="muted">{label}</span>
      <span className="mono">{value}</span>
    </div>
  );
  return (
    <div className="card stack" style={{ maxWidth: 640 }}>
      <div>
        <div className="muted small">{t('ver.running')}</div>
        <div style={{ fontSize: 22, fontWeight: 700 }}>
          {versionLabel(sv?.version ?? CLIENT_VERSION, sv?.build ?? CLIENT_BUILD)}
        </div>
      </div>
      <div className="stack small" style={{ gap: 6 }}>
        <b>{t('ver.server')}</b>
        {row(t('ver.version'), sv ? versionLabel(sv.version, sv.build) : '—')}
        {row(t('ver.commitAt'), fmtDateTime(sv?.build.committedAt, lang))}
        {row(t('ver.started'), fmtDateTime(sv?.started, lang))}
        <b style={{ marginTop: 8 }}>{t('ver.screens')}</b>
        {row(t('ver.version'), versionLabel(CLIENT_VERSION, CLIENT_BUILD))}
        {row(t('ver.commitAt'), fmtDateTime(CLIENT_BUILD.committedAt, lang))}
        {row(t('ver.built'), fmtDateTime(CLIENT_BUILD.builtAt, lang))}
      </div>
      {sv?.build.dirty && <div className="muted small">{t('ver.dirty')}</div>}
      {stale ? (
        <div className="alert warn stack" style={{ gap: 8 }}>
          <span>
            {t('ver.stale', {
              c: versionLabel(CLIENT_VERSION, CLIENT_BUILD),
              s: versionLabel(sv!.version, sv!.build),
            })}
          </span>
          <button className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={hardReload}>
            {t('ver.reload')}
          </button>
        </div>
      ) : (
        sv && <div className="muted small">{t('ver.same')}</div>
      )}
    </div>
  );
}

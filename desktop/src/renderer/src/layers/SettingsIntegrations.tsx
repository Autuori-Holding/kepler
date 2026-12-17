// Settings › Integrations: Google Calendar (many accounts, each with its calendars), Slack, Asana and ElevenLabs for
// voice input (SettingsVoice.tsx). The agent’s card is the same component, shown in Settings › Agents.
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { writableCalendars } from '../../../shared/calendar';
import { TAG_COLORS } from '../actions';
import { ago, integrationError, useIntegrations, type Calendar, type Connection, type IntegrationsSource, type Provider } from '../integrationsData';
import { Offline, useLoadState } from '../Connection';
import { toast } from '../store';
import { brandLogo } from '../brands';
import { ProviderMark } from '../ProviderMark';
import { VoiceCard } from './SettingsVoice';
import './SettingsIntegrations.css';
import { CANVAS, CANVAS_NAME, CANVAS_ENV } from '../../../shared/canvasAgent';
import { locale, type Key } from '../../../shared/i18n';
import { useT } from '../../../shared/i18n/react';
import { Rich } from './SettingsLanguage';

/** Each provider, with the deployment environment variables it needs before it can connect. */
export const PROVIDERS: { id: Provider; name: string; purpose: Key; vars: string[] }[] = [
  { id: 'google', name: 'Google Calendar', purpose: 'settings.integrations.purpose.google', vars: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'] },
  { id: 'slack', name: 'Slack', purpose: 'settings.integrations.purpose.slack', vars: ['SLACK_CLIENT_ID', 'SLACK_CLIENT_SECRET', 'SLACK_SIGNING_SECRET'] },
  { id: 'asana', name: 'Asana', purpose: 'settings.integrations.purpose.asana', vars: ['ASANA_CLIENT_ID', 'ASANA_CLIENT_SECRET'] },
  { id: CANVAS, name: CANVAS_NAME, purpose: 'settings.integrations.purpose.canvas', vars: [`${CANVAS_ENV}_CLIENT_ID`] },
];

export function ProviderGlyph({ provider, size = 16 }: { provider: Provider; size?: number }): ReactElement {
  if (provider === CANVAS) return <ProviderMark provider={CANVAS} size={size} />;
  return <img src={brandLogo(provider)} width={size} height={size} alt="" />;
}

const syncIcon = (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M11.6 6.2A4.7 4.7 0 0 0 3.2 4.4M2.4 7.8a4.7 4.7 0 0 0 8.4 1.8" />
    <path d="M3 2v2.6h2.6M11 12V9.4H8.4" />
  </svg>
);

const run = (work: Promise<unknown>) => void work.catch((e: unknown) => toast(integrationError(e), false, 'error'));

function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(t);
  }, []);
  return now;
}

export function SettingsIntegrations(): ReactElement {
  const list = useIntegrations(), shown = useLoadState(list.ready);
  const t = useT();
  return (
    <>
      <header className="st-ph">
        <div>
          <h1>{t('settings.nav.integrations')}</h1>
          <p>{t('settings.integrations.capyNote')}</p>
        </div>
      </header>
      {list.error ? <div className="si-alert" role="alert">{list.error}</div> : null}
      {shown === 'loading' ? (
        [0, 1, 2].map((i) => (
          <section key={i} className="st-card si-card skel" aria-busy="true" aria-label={t('settings.loadingLabel')}>
            <div className="si-skel">
              <span className="lg" />
              <span className="ls">
                <i style={{ width: '30%' }} />
                <i style={{ width: '58%' }} />
              </span>
            </div>
          </section>
        ))
      ) : shown === 'offline' ? (
        <section className="st-card">
          <Offline what="connections" />
        </section>
      ) : (
        <>
          {PROVIDERS.filter((p) => p.id !== CANVAS).map((p) => <ProviderCard key={p.id} p={p} list={list} />)}
          <VoiceCard />
        </>
      )}
    </>
  );
}

/**
 * One provider's card: its accounts, Connect or Add account, or Needs setup with what the deployment still needs behind
 * How to set up. Integrations shows Google Calendar, Slack and Asana; the canvas agent is an agent, so Settings › Agents shows its card.
 */
export function ProviderCard({ p, list, children }: { p: (typeof PROVIDERS)[number]; list: ReturnType<typeof useIntegrations>; children?: ReactNode }): ReactElement {
  const { providers, connections, calendars, ready, source } = list;
  const [pending, setPending] = useState<number | null>(null);
  const [doomed, setDoomed] = useState<Connection | null>(null);
  const [setup, setSetup] = useState(false);
  const now = useNow();
  const t = useT();
  const mine = connections.filter((c) => c.provider === p.id);
  const configured = providers.find((x) => x.provider === p.id)?.configured ?? false;
  const canAdd = p.id === 'google' || !mine.length;
  const needsSetup = ready && !configured && p.id !== CANVAS;

  useEffect(() => {
    if (pending === null) return;
    if (mine.length > pending) return setPending(null);
    const t = setTimeout(() => setPending(null), 20000);
    return () => clearTimeout(t);
  }, [pending, mine.length]);

  const connect = () => {
    if (!source) return;
    setPending(mine.length);
    source.startConnect(p.id).catch((e: unknown) => {
      setPending(null);
      toast(integrationError(e), false, 'error');
    });
  };

  return (
    <section className="st-card si-card" aria-label={p.name}>
      <div className="si-head">
        <span className="si-logo">
          <ProviderGlyph provider={p.id} size={20} />
        </span>
        <div className="st-rt">
          <b>{p.name}</b>
          <span>{t(p.purpose, { agent: CANVAS_NAME })}</span>
        </div>
        <div className="st-rc">
          {!ready ? null : needsSetup ? (
            <>
              <span className="si-setup">{t('settings.integrations.needsSetup')}</span>
              <button className="btn ghost" aria-expanded={setup} onClick={() => setSetup(!setup)}>
                {t('settings.integrations.howTo')}
              </button>
            </>
          ) : canAdd && configured ? (
            <button className="btn pri" disabled={pending !== null || !source} onClick={connect}>
              {pending !== null ? t('settings.integrations.continueInBrowser') : t(mine.length ? 'settings.accounts.add' : 'settings.connect')}
            </button>
          ) : null}
        </div>
      </div>
      {needsSetup && setup ? (
        <div className="si-note">
          <Rich
            text={t(p.id === 'slack' ? 'settings.integrations.setupSlack' : 'settings.integrations.setup')}
            parts={{
              manifest: <code>docs/slack-app-manifest.yml</code>,
              vars: new Intl.ListFormat(locale(), { type: 'conjunction' }).formatToParts(p.vars).map((part, i) => (part.type === 'element' ? <code key={i}>{part.value}</code> : <Fragment key={i}>{part.value}</Fragment>)),
              command: <code>npx convex env set</code>,
              doc: <code>docs/self-hosting.md</code>,
            }}
          />
        </div>
      ) : null}
      {source
        ? mine.map((c) => (
            <Account key={c._id} c={c} calendars={calendars.filter((x) => x.connectionId === c._id)} source={source} now={now} onDisconnect={() => setDoomed(c)} onReconnect={connect} />
          ))
        : null}
      {p.id === 'google' && source ? <SessionCalendar calendars={calendars} connections={connections} source={source} /> : null}
      {children}
      {doomed && source ? (
        <ConfirmDisconnect
          name={doomed.label}
          text={doomed.provider === 'google' ? t('settings.integrations.disconnectGoogle', { name: p.name }) : t('settings.integrations.disconnectInbox')}
          onCancel={() => setDoomed(null)}
          onConfirm={() => {
            setDoomed(null);
            run(source.disconnect(doomed._id));
            toast(t('settings.disconnectedName', { name: doomed.label }), false, 'success');
          }}
        />
      ) : null}
    </section>
  );
}

/** "Show task sessions on": off, or one of the calendars Kepler can write to. */
function SessionCalendar({ calendars, connections, source }: { calendars: Calendar[]; connections: Connection[]; source: IntegrationsSource }): ReactElement | null {
  const t = useT();
  const choices = writableCalendars(calendars, connections);
  const current = calendars.find((x) => x.sessions);
  const conn = connections.find((x) => x._id === current?.connectionId);
  const options = current && conn && !choices.some((x) => x.cal._id === current._id) ? [...choices, { cal: current, conn }] : choices;
  if (!options.length) return null;
  const accounts = new Set(options.map((x) => x.conn._id)).size;
  return (
    <div className="si-acct">
      <div className="st-row">
        <div className="st-rt">
          <b>{t('settings.integrations.sessionsOn')}</b>
          <span>{t('settings.integrations.sessionsOnDesc')}</span>
        </div>
        <div className="st-rc">
          <select className="dsel" aria-label={t('settings.integrations.sessionsOn')} value={current?._id ?? ''} onChange={(e) => run(source.setSessionCalendar(e.target.value || null))}>
            <option value="">{t('settings.off')}</option>
            {options.map((x) => (
              <option key={x.cal._id} value={x.cal._id}>
                {accounts > 1 && x.cal.name !== x.conn.label ? `${x.cal.name} · ${x.conn.label}` : x.cal.name}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
}

function Account({ c, calendars, source, now, onDisconnect, onReconnect }: { c: Connection; calendars: Calendar[]; source: IntegrationsSource; now: number; onDisconnect: () => void; onReconnect: () => void }): ReactElement {
  const [syncing, setSyncing] = useState<{ from: number | undefined } | null>(null);
  const [picking, setPicking] = useState<{ id: string; rect: DOMRect } | null>(null);
  const t = useT();
  const busy = !!syncing && syncing.from === c.lastSyncAt;
  useEffect(() => {
    if (!syncing) return;
    if (c.lastSyncAt !== syncing.from) return setSyncing(null);
    const t = setTimeout(() => setSyncing(null), 15000);
    return () => clearTimeout(t);
  }, [syncing, c.lastSyncAt]);
  const status = busy ? t('settings.integrations.syncing') : c.status === 'error' ? c.error || t('settings.integrations.syncFailed') : c.lastSyncAt ? t('settings.integrations.synced', { ago: ago(c.lastSyncAt, now) }) : t('settings.integrations.syncing');
  const picked = calendars.find((x) => x._id === picking?.id);
  const sorted = [...calendars].sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));
  return (
    <div className="si-acct">
      <div className="si-arow">
        <i className={`si-dot ${c.status === 'error' ? 'bad' : 'ok'}`} />
        <div className="si-at">
          <b>{c.label}</b>
          <span className={c.status === 'error' && !busy ? 'bad' : ''}>
            {status}
            {c.provider === 'google' && c.canEdit === false && c.status === 'active' ? (
              <>
                {' · '}
                <button className="si-link" onClick={onReconnect}>
                  {t('settings.integrations.reconnectToEdit')}
                </button>
              </>
            ) : null}
          </span>
        </div>
        <div className="si-acts">
          {c.status === 'error' && !busy ? (
            <button className="btn ghost" onClick={onReconnect}>
              {t('settings.integrations.reconnect')}
            </button>
          ) : null}
          <button
            className="btn ghost si-sync"
            disabled={busy}
            onClick={() => {
              setSyncing({ from: c.lastSyncAt });
              run(source.syncNow(c._id, true));
            }}
          >
            <span className={busy ? 'si-spin' : ''}>{syncIcon}</span>
            {t('settings.integrations.syncNow')}
          </button>
          <button className="btn ghost" onClick={onDisconnect}>
            {t('settings.disconnect')}
          </button>
        </div>
      </div>
      {sorted.length ? (
        <div className="si-cals" role="list" aria-label={t('settings.integrations.calendarsIn', { name: c.label })}>
          {sorted.map((cal) => (
            <div key={cal._id} role="listitem" className={`si-cal ${cal.enabled ? '' : 'off'}`}>
              <button className="si-color" title={t('settings.color')} aria-label={t('settings.integrations.colorFor', { name: cal.name })} style={{ ['--c' as string]: cal.color }} onClick={(e) => setPicking({ id: cal._id, rect: e.currentTarget.getBoundingClientRect() })} />
              <span className="si-cname">{cal.name}</span>
              {cal.primary ? <span className="si-tag">{t('settings.integrations.primary')}</span> : null}
              <button role="switch" aria-checked={cal.enabled} aria-label={t('settings.integrations.showName', { name: cal.name })} className={`st-sw ${cal.enabled ? 'on' : ''}`} onClick={() => run(source.setCalendar(cal._id, { enabled: !cal.enabled }))}>
                <i />
              </button>
            </div>
          ))}
        </div>
      ) : null}
      {picking && picked ? (
        <ColorPop
          anchor={picking.rect}
          current={picked.color}
          onClose={() => setPicking(null)}
          onPick={(color) => {
            setPicking(null);
            if (color !== picked.color) run(source.setCalendar(picked._id, { color }));
          }}
        />
      ) : null}
    </div>
  );
}

function ColorPop({ anchor, current, onPick, onClose }: { anchor: DOMRect; current: string; onPick: (c: string) => void; onClose: () => void }): ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const colors = TAG_COLORS.includes(current) ? TAG_COLORS : [current, ...TAG_COLORS.slice(0, -1)];
  const t = useT();
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const below = anchor.bottom + 6 + height <= window.innerHeight - 8;
    setPos({ left: Math.max(8, Math.min(anchor.left - 6, window.innerWidth - width - 8)), top: below ? anchor.bottom + 6 : anchor.top - 6 - height });
    el.focus();
  }, [anchor]);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    document.addEventListener('pointerdown', down, true);
    return () => document.removeEventListener('pointerdown', down, true);
  }, [onClose]);
  return (
    <div
      ref={ref}
      className="st-pop"
      role="listbox"
      aria-label={t('settings.integrations.calendarColor')}
      tabIndex={-1}
      style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? 'visible' : 'hidden' }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      {colors.map((c, i) => (
        <button key={c} role="option" aria-selected={c === current} aria-label={t('settings.tags.colorN', { n: i + 1 })} className={`st-swatch ${c === current ? 'on' : ''}`} style={{ ['--c' as string]: c }} onClick={() => onPick(c)} />
      ))}
    </div>
  );
}

/** Asks before a Disconnect that throws something away: what leaves Kepler, and that nothing changes at the other end. */
export function ConfirmDisconnect({ name, text, onConfirm, onCancel, verb = 'disconnect' }: { name: string; text: string; onConfirm: () => void; onCancel: () => void; verb?: 'disconnect' | 'delete' }): ReactElement {
  const ok = useRef<HTMLButtonElement>(null);
  const t = useT();
  const del = verb === 'delete';
  useEffect(() => {
    ok.current?.focus();
  }, []);
  return (
    <div
      className="st-confirm"
      onPointerDown={(e) => e.target === e.currentTarget && onCancel()}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }}
    >
      <div className="st-dialog" role="alertdialog" aria-label={t(del ? 'settings.deleteName' : 'settings.disconnectName', { name })}>
        <h2>{t(del ? 'settings.deleteTitle' : 'settings.disconnectTitle', { name })}</h2>
        <p>{text}</p>
        <div className="st-dialog-f">
          <button className="btn ghost" onClick={onCancel}>
            {t('settings.cancel')}
          </button>
          <button ref={ok} className="btn st-danger" onClick={onConfirm}>
            {t(del ? 'settings.delete' : 'settings.disconnect')}
          </button>
        </div>
      </div>
    </div>
  );
}

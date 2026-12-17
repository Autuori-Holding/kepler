// The main process keeps its own Convex subscription so the menu bar, notifications and the dock badge
// work with no window open.
import { ConvexClient, type AuthTokenFetcher } from 'convex/browser';
import { getFunctionName, type FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import { linkHour, refusesWindow } from '../shared/fileLinks';
import { Model } from '../shared/model';
import type { Counts, InboxItem } from '../shared/integrations';
import type { PlainPanelChat } from '../shared/agentsPanel';
import { watchSnapshot } from '../shared/sync';
import type { Snapshot } from '../shared/types';

let client: ConvexClient | null = null;
let unsubscribe: (() => void) | null = null;
let unsubscribeInbox: (() => void) | null = null;
let unsubscribeCounts: (() => void) | null = null;
let unsubscribePlain: (() => void) | null = null;
let windowCheck: ReturnType<typeof setInterval> | null = null;
let model: Model | null = null;

export const currentModel = (): Model | null => model;

/** The process's Convex client, for the local agents' subscription; null while no deployment is set. */
export const dataClient = (): ConvexClient | null => client;

/** `fetchToken` signs the connection in to this Mac's Kepler account (session.ts). */
export function connectData(url: string, fetchToken: AuthTokenFetcher | null, onChange: (m: Model | null) => void, onInbox: (items: InboxItem[] | null) => void, onCounts: (counts: Counts | null) => void, onPlain: (chats: PlainPanelChat[] | null) => void): void {
  unsubscribe?.();
  unsubscribeInbox?.();
  unsubscribeCounts?.();
  unsubscribePlain?.();
  unsubscribePlain = null;
  onPlain(null);
  if (windowCheck) clearInterval(windowCheck);
  windowCheck = null;
  onInbox(null);
  onCounts(null);
  void client?.close();
  client = null;
  model = null;
  onChange(null);
  if (!url) return;
  try {
    client = new ConvexClient(url);
  } catch (e) {
    console.error('[kepler] Convex client failed:', e);
    return;
  }
  if (fetchToken) client.setAuth(fetchToken);
  const watching = client;
  unsubscribe = watchSnapshot(
    (query, args) => ({
      localQueryResult: () => watching.client.localQueryResult(getFunctionName(query), args) as FunctionReturnType<typeof query> | undefined,
      onUpdate: (callback) => watching.onUpdate(query, args, callback, callback),
    }),
    (snap) => {
      model = new Model(snap as Snapshot);
      onChange(model);
    },
    (err) => console.error('[kepler] snapshot query failed:', err instanceof Error ? err.message : err),
  );
  // The inbox is watched with the same link window as the renderer (@shared/fileLinks), so both share one server
  // result; it moves on with the clock. A backend from before link windows is watched without one.
  let linkWindow: number | null = linkHour(Date.now());
  const watchInbox = () => {
    unsubscribeInbox?.();
    unsubscribeInbox = watching.onUpdate(
      api.inbox.list,
      linkWindow === null ? {} : { window: linkWindow },
      (items) => onInbox(items as InboxItem[]),
      (err) => {
        if (linkWindow === null || !refusesWindow(err)) return console.error('[kepler] inbox query failed:', err.message);
        linkWindow = null;
        watchInbox();
      },
    );
  };
  watchInbox();
  windowCheck = setInterval(() => {
    if (linkWindow === null || linkHour(Date.now()) === linkWindow) return;
    linkWindow = linkHour(Date.now());
    watchInbox();
  }, 60_000);
  unsubscribeCounts = client.onUpdate(
    api.attention.counts,
    {},
    (counts) => onCounts(counts),
    (err) => console.error('[kepler] attention query failed:', err.message),
  );
  unsubscribePlain = client.onUpdate(
    api.plainChats.list,
    {},
    (chats) => onPlain(chats),
    (err) => console.error('[kepler] plain chats query failed:', err.message),
  );
}

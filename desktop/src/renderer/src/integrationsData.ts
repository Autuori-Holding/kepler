// Desktop wiring for the shared integrations module: the configured deployment and the browser.
import { CLEAR_CHATS_RETIRED, type ClearAfter } from '../../shared/agents';
import { keepAgentSends } from '../../shared/agentOutbox';
import type { PendingCaptainSend } from '../../shared/captains';
import { getConfig, setConfig, useConfig } from './config';
import { bridge } from './platform';
import { LANGUAGE_PREF, languagePref, matchLanguage, t, type LanguagePref } from '../../shared/i18n';
import { PROFILE_PREFS, type ProfileField } from '../../shared/profile';
import { draftSync } from './drafts';
import { getUI, setUI, toast, useUI } from './store';
import { ZONE_PREFS } from '../../shared/timeZone';
import { NOTIFY_PREF, withSource, type NotifySource } from '../../shared/notifySources';
import {
  connectIntegrations as connect,
  getIntegrationsSource,
  useAttentionFrom,
  useCalendarEventsFrom,
  useEventDetailsFrom,
  useCaptainFrom,
  useCapyModelsFrom,
  useModelDefaultsFrom,
  useAgentConnectionsFrom,
  useCapyWebFrom,
  useCaptainsFrom,
  useFlightFrom,
  useInboxFrom,
  useInboxUnreadFrom,
  useIntegrationsFrom,
  useIntegrationsSourceFor,
  useSharedPrefFrom,
  useDeviceLanguageFrom,
  usePrefsFrom,
  useDraftSyncFrom,
  useForegroundFrom,
  useReportZoneFrom,
  useConnectedFrom,
  useResumeSendsFrom,
  keepCaptainSends,
  type EventDetails,
  type ExternalEvent,
  type IntegrationsList,
  type IntegrationsSource,
  type InboxItem,
} from '../../shared/integrations';

export * from '../../shared/integrations';

/**
 * Messages still on their way, to Captains and to Kepler Agent, are kept in localStorage, so quitting Kepler or a crash can't
 * lose one; Captain views stay in memory.
 */
keepCaptainSends({
  read: (id) => globalThis.localStorage?.getItem(`kepler.sends.${id}`) ?? null,
  write: (id, json) => globalThis.localStorage?.setItem(`kepler.sends.${id}`, json),
});
keepAgentSends({
  read: (id) => globalThis.localStorage?.getItem(`kepler.sends.${id}`) ?? null,
  write: (id, json) => globalThis.localStorage?.setItem(`kepler.sends.${id}`, json),
});

/** Opens a URL in the default browser: Electron's window open handler hands http(s) URLs to shell.openExternal. */
export function openExternal(url: string): void {
  if (/^https?:\/\//.test(url)) window.open(url, '_blank', 'noopener');
}

export const connectIntegrations = (url: string): IntegrationsSource => connect(url, openExternal);

/** The shared integrations connection for the configured deployment, or null before Convex is set up. */
export function useIntegrationsSource(): IntegrationsSource | null {
  const config = useConfig();
  return useIntegrationsSourceFor(config?.convexUrl, openExternal);
}

export const useIntegrations = (): IntegrationsList & { ready: boolean; error: string | null; source: IntegrationsSource | null } => useIntegrationsFrom(useIntegrationsSource());
export const useInbox = (): { items: InboxItem[]; unread: number; ready: boolean; error: string | null; source: IntegrationsSource | null } => useInboxFrom(useIntegrationsSource());
/** Just the unread count, for the sidebar badge. Zero until the backend answers. */
export const useInboxUnread = (): number => useInboxUnreadFrom(useIntegrationsSource());
/** Your Capy Captains, reread every 15 seconds while Agents is on screen; otherwise as the server last stored them. */
export const useCaptains = (onScreen: boolean) => useCaptainsFrom(useIntegrationsSource(), onScreen, 'agents');
/** The agents you've connected, with what each can do; null until the backend answers. */
export const useAgentConnections = () => useAgentConnectionsFrom(useIntegrationsSource());
/** Points Capy links at the Capy server the connection was saved with (useCapyWebFrom); App calls it once. */
export const useCapyWeb = () => useCapyWebFrom(useIntegrationsSource());
/** What your Captains' crews have in flight, reread every 20 seconds while `open` and the app is visible. */
export const useFlight = (open: boolean) => useFlightFrom(useIntegrationsSource(), open, 'agents');
export const useCaptain = (id: string, onScreen?: boolean, landing?: PendingCaptainSend | null) => useCaptainFrom(useIntegrationsSource(), id, onScreen, landing);
/** Capy's model catalog for the model picker, read once and kept for ten minutes; nothing is asked while `on` is false. */
export function useCapyModels(on = true) {
  const source = useIntegrationsSource();
  return useCapyModelsFrom(on ? source : null);
}
/** Kepler's model defaults (workspace, each agent's) and the Capy project; null until the backend answers. */
export function useModelDefaults() {
  return useModelDefaultsFrom(useIntegrationsSource());
}
/** Every counter and badge as the backend counts them. */
export const useAttention = () => useAttentionFrom(useIntegrationsSource());

/** Keeps the settings the Mac shares with the phone in step (mount once, in App). */
export function useSharedPrefs(): void {
  const source = useIntegrationsSource(), { clearChats, profile, language } = useUI();
  const applyProfile = (field: ProfileField) => (value: string) => setUI({ profile: { ...getUI().profile, [field]: value } });
  useSharedPrefFrom(source, 'clearChats', clearChats, (value) => setUI({ clearChats: value as ClearAfter }), CLEAR_CHATS_RETIRED);
  useSharedPrefFrom(source, PROFILE_PREFS.name, profile.name, applyProfile('name'));
  useSharedPrefFrom(source, PROFILE_PREFS.title, profile.title, applyProfile('title'));
  useSharedPrefFrom(source, PROFILE_PREFS.photo, profile.photo, applyProfile('photo'));
  useSharedPrefFrom(source, LANGUAGE_PREF, language, (value) => showLanguage(languagePref(value)));
  useDeviceLanguageFrom(source, language, matchLanguage(navigator.languages));
}

/** Draws the app in a language and tells the main process, whose menus and notifications follow it. */
function showLanguage(language: LanguagePref): void {
  setUI({ language });
  if (getConfig()?.language !== language) void bridge.saveConfig({ language }).then(setConfig, () => undefined);
}

/** Settings › Language: here at once, on this Mac's menus and notifications, and on every other device through the backend. */
export function setLanguagePref(value: LanguagePref): void {
  showLanguage(value);
  void getIntegrationsSource()?.setPref(LANGUAGE_PREF, value).catch(() => undefined);
}

/** Keeps Captain, crew thread and agent chat drafts in step with the phone (mount once, in App). */
export const useDraftSync = (): void => useDraftSyncFrom(useIntegrationsSource(), draftSync);

/** Tells the backend while the window is shown, so Slack is checked every minute, and this Mac's time zone (mount once, in App). */
export function useForeground(): void {
  const source = useIntegrationsSource();
  useForegroundFrom(source);
  useReportZoneFrom(source);
}

/** Sends what an earlier run left unsent: Captain messages and agent replies (mount once, in App). */
export const useResumeSends = (): void => useResumeSendsFrom(useIntegrationsSource());

/** Whether the connection to the backend is up. */
export const useConnected = (): boolean => useConnectedFrom(useIntegrationsSource());

/** Settings → Clear finished chats after: here at once, and on the phone through the backend. */
export function setClearChats(value: ClearAfter): void {
  setUI({ clearChats: value });
  void getIntegrationsSource()?.setPref('clearChats', value).catch(() => undefined);
}

/** The settings both apps share, as the backend holds them; undefined until it answers. */
export const usePrefs = (): Record<string, string> | undefined => usePrefsFrom(useIntegrationsSource());

/** Settings → General → Time zone: a zone to pin for every device, or '' to follow the device you used last. */
export function setTimeZone(tz: string): void {
  void getIntegrationsSource()?.setPref(ZONE_PREFS.pinned, tz).catch(() => toast(t('settings.timeZone.saveFailed')));
}

/** Settings → Notifications → Notify me about: one source on or off, for every device. */
export function setNotifySource(off: ReadonlySet<NotifySource>, source: NotifySource, on: boolean): void {
  void getIntegrationsSource()?.setPref(NOTIFY_PREF, withSource(off, source, on)).catch(() => toast(t('settings.saveSettingFailed')));
}

/** Settings → Profile: here at once, and in Convex, where Kepler Agent reads your name. */
export function setProfile(field: ProfileField, value: string): void {
  setUI({ profile: { ...getUI().profile, [field]: value } });
  void getIntegrationsSource()?.setPref(PROFILE_PREFS[field], value).catch(() => undefined);
}

export const useEventDetails = (id: string | null): EventDetails | null | undefined => useEventDetailsFrom(useIntegrationsSource(), id);
export const useCalendarEvents = (from: string, to: string): { events: ExternalEvent[]; ready: boolean; error: string | null } => useCalendarEventsFrom(useIntegrationsSource(), from, to);

import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import type { PushConfig, PushPreferences, PushSubscriptionRecord } from '../api/types';

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const output = new Uint8Array(new ArrayBuffer(raw.length));
  for (let index = 0; index < raw.length; index += 1) {
    output[index] = raw.charCodeAt(index);
  }
  return output;
}

function deviceLabel(subscription: PushSubscriptionRecord): string {
  if (subscription.userAgent) return subscription.userAgent;
  try {
    return new URL(subscription.endpoint).host;
  } catch {
    return 'This device';
  }
}

function isIos(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const navigatorWithStandalone = navigator as Navigator & { standalone?: boolean };
  return window.matchMedia('(display-mode: standalone)').matches || navigatorWithStandalone.standalone === true;
}

export function PushPanel({ onClose }: { onClose: () => void }) {
  const [config, setConfig] = useState<PushConfig | null>(null);
  const [subscriptions, setSubscriptions] = useState<PushSubscriptionRecord[]>([]);
  const [preferences, setPreferences] = useState<PushPreferences | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const supported = typeof navigator !== 'undefined'
    && 'serviceWorker' in navigator
    && 'PushManager' in window
    && 'Notification' in window;

  const refreshSubscriptions = useCallback(async () => {
    setSubscriptions(await api.listPushSubscriptions());
  }, []);

  useEffect(() => {
    let active = true;
    Promise.all([api.pushConfig(), api.listPushSubscriptions(), api.getPushPreferences()])
      .then(([nextConfig, nextSubscriptions, nextPreferences]) => {
        if (!active) return;
        setConfig(nextConfig);
        setSubscriptions(nextSubscriptions);
        setPreferences(nextPreferences);
      })
      .catch((cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : 'Could not load push settings');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  async function subscribe(): Promise<void> {
    if (!config) return;
    setBusy('subscribe');
    setError(null);
    setMessage(null);
    try {
      if (!supported) {
        throw new Error('This browser does not support Web Push.');
      }
      if (Notification.permission !== 'granted') {
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') throw new Error('Notification permission was not granted.');
      }
      const workerUrl = new URL('sw.js', document.baseURI).href;
      const registration = await navigator.serviceWorker.register(workerUrl);
      await navigator.serviceWorker.ready;
      let subscription = await registration.pushManager.getSubscription();
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(config.publicKey),
        });
      }
      const raw = subscription.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
      if (!raw.endpoint || !raw.keys?.p256dh || !raw.keys?.auth) {
        throw new Error('The browser returned an incomplete push subscription.');
      }
      await api.subscribePush({
        endpoint: raw.endpoint,
        keys: { p256dh: raw.keys.p256dh, auth: raw.keys.auth },
        userAgent: navigator.userAgent,
      });
      await refreshSubscriptions();
      setMessage('This device is subscribed.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not subscribe this device');
    } finally {
      setBusy('');
    }
  }

  async function unsubscribe(subscription: PushSubscriptionRecord): Promise<void> {
    setBusy(subscription.id);
    setError(null);
    setMessage(null);
    try {
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        const registration = await navigator.serviceWorker.getRegistration();
        const current = registration ? await registration.pushManager.getSubscription() : null;
        if (current?.endpoint === subscription.endpoint) {
          await current.unsubscribe().catch(() => undefined);
        }
      }
      await api.unsubscribePush(subscription.id);
      await refreshSubscriptions();
      setMessage('Device removed.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not remove this device');
    } finally {
      setBusy('');
    }
  }

  async function sendTest(): Promise<void> {
    setBusy('test');
    setError(null);
    setMessage(null);
    try {
      const result = await api.sendTestPush();
      if (result.sent > 0) {
        setMessage(`Test push sent to ${result.sent} device${result.sent === 1 ? '' : 's'}.`);
      } else if (result.gone > 0) {
        setMessage('The push service reported the device expired; it was removed.');
      } else {
        setMessage('No device received the test push.');
      }
      await refreshSubscriptions();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not send the test push');
    } finally {
      setBusy('');
    }
  }

  async function togglePreference(key: keyof PushPreferences, value: boolean): Promise<void> {
    setBusy(key);
    setError(null);
    try {
      setPreferences(await api.updatePushPreferences({ [key]: value }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save notification preferences');
    } finally {
      setBusy('');
    }
  }

  const preferenceRows: Array<{ key: keyof PushPreferences; label: string }> = [
    { key: 'runFinished', label: 'A run finishes' },
    { key: 'runFailed', label: 'A run fails' },
    { key: 'needsDecision', label: 'A decision needs me' },
    { key: 'routineLimit', label: 'A routine hits its daily limit' },
  ];

  return (
    <div className="k-push-overlay" role="presentation" onClick={onClose}>
      <section
        className="k-push-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="k-push-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="k-push-panel__head">
          <div>
            <p className="k-eyebrow">Notifications</p>
            <h2 id="k-push-title">Push notifications</h2>
          </div>
          <button type="button" className="k-button k-button--ghost" onClick={onClose}>
            Close
          </button>
        </div>

        {isIos() && !isStandalone() && (
          <p className="k-push-note">
            On iPhone and iPad, add Kepler to the Home Screen first, then enable notifications here.
          </p>
        )}
        <p className="k-push-note">
          A push carries only a notification id and a short title. Details stay in Kepler and no repository
          content is sent.
        </p>

        {loading ? (
          <p className="k-description">Loading push settings…</p>
        ) : (
          <>
            {error && <p className="k-push-error" role="alert">{error}</p>}
            {message && <p className="k-push-ok" role="status">{message}</p>}

            <div className="k-push-section">
              <h3>Devices</h3>
              {!supported && (
                <p className="k-description">This browser does not support Web Push.</p>
              )}
              {supported && (
                <button
                  type="button"
                  className="k-button k-button--primary"
                  onClick={() => void subscribe()}
                  disabled={busy === 'subscribe' || !config?.enabled}
                >
                  {busy === 'subscribe' ? 'Subscribing…' : 'Subscribe this device'}
                </button>
              )}
              {subscriptions.length === 0 ? (
                <p className="k-description">No subscribed devices yet.</p>
              ) : (
                <ul className="k-push-devices">
                  {subscriptions.map((subscription) => (
                    <li key={subscription.id}>
                      <span title={deviceLabel(subscription)}>{deviceLabel(subscription)}</span>
                      <button
                        type="button"
                        className="k-button k-button--ghost"
                        onClick={() => void unsubscribe(subscription)}
                        disabled={busy === subscription.id}
                      >
                        {busy === subscription.id ? 'Removing…' : 'Remove'}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {supported && (
                <button
                  type="button"
                  className="k-button k-button--ghost"
                  onClick={() => void sendTest()}
                  disabled={busy === 'test' || subscriptions.length === 0}
                >
                  {busy === 'test' ? 'Sending…' : 'Send test push'}
                </button>
              )}
            </div>

            <div className="k-push-section">
              <h3>Send me a push when</h3>
              {preferences ? (
                <div className="k-push-prefs">
                  {preferenceRows.map((row) => (
                    <label key={row.key}>
                      <input
                        type="checkbox"
                        checked={preferences[row.key]}
                        disabled={busy === row.key}
                        onChange={(event) => void togglePreference(row.key, event.target.checked)}
                      />
                      <span>{row.label}</span>
                    </label>
                  ))}
                </div>
              ) : (
                <p className="k-description">Preferences are not available.</p>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}

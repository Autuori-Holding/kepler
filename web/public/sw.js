self.addEventListener('push', (event) => {
  let payload = { id: '', title: 'Kepler' };
  try {
    if (event.data) {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') payload = { id: parsed.id ?? '', title: parsed.title ?? 'Kepler' };
    }
  } catch {
    // Keep the generic title when the payload is not JSON.
  }
  const title = typeof payload.title === 'string' && payload.title ? payload.title : 'Kepler';
  const id = typeof payload.id === 'string' ? payload.id : '';
  event.waitUntil(
    self.registration.showNotification(title, {
      body: 'Open Kepler to see what changed.',
      tag: id || title,
      icon: './favicon.svg',
      badge: './favicon.svg',
      data: { id, url: './' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windows) {
        if ('focus' in client) {
          await client.focus();
          client.postMessage({ type: 'kepler-push-click', id: data.id || null });
          return;
        }
      }
      await self.clients.openWindow(new URL('./', self.registration.scope).href);
    })(),
  );
});

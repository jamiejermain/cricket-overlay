// sw.js – shows the match alerts (web push) for the live match centre (card.html?ch=…).
// No offline caching: the pages always load fresh from the site.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { title: 'Cricket', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Cricket', {
    body: d.body || '', tag: d.tag || undefined, icon: 'icon-192.png?v=3', badge: 'icon-192.png?v=3', data: { ch: d.ch || '' },
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const ch = (e.notification.data && e.notification.data.ch) || '';
  const url = new URL('card.html' + (ch ? '?ch=' + encodeURIComponent(ch) : ''), self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(ws => {
    for (const w of ws) if (w.url.includes('card.html') && 'focus' in w) return w.focus();
    return self.clients.openWindow(url);
  }));
});

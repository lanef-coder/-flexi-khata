// Shows the payment alert when the app is in the background, and opens the app when it is tapped.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => { const c = list.find(x => x.url.includes('/app/')); return c ? c.focus() : self.clients.openWindow('/app/'); }));
});

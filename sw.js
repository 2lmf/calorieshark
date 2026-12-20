// Stari CalorieShark service worker: obriši cache, odjavi se i prebaci otvorene prozore na novu adresu.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (event) {
  event.waitUntil((async function () {
    const keys = await caches.keys();
    await Promise.all(keys.map(function (k) { return caches.delete(k); }));
    await self.registration.unregister();
    const clients = await self.clients.matchAll({ type: 'window' });
    clients.forEach(function (c) { c.navigate('https://2lmf-pro.hr/calorieshark/'); });
  })());
});

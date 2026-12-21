// Minimaler Service Worker: nur für die Installierbarkeit als App. Kein Caching, damit nie eine alte Version hängt.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});

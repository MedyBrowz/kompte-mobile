// Service worker : l'appli s'ouvre instantanément (fichiers en cache) et se met à jour
// en arrière-plan. Les données, elles, viennent toujours de Supabase.
// « Nuit irisée » : version à part, dans son propre dossier. Même site que l'ancienne : ne vider que ses propres caches.
const PREFIXE = 'kompte-nuit-';
const CACHE = PREFIXE + 'v4';
const SHELL = ['./', 'index.html', 'style.css?v=4', 'app.js?v=4', 'manifest.webmanifest', 'manifest-noir.webmanifest',
  'icons/app-blanc-192.png', 'icons/app-noir-192.png', 'icons/logo-blanc.png', 'icons/logo-noir.png',
  'polices/Inter-Regular.ttf', 'polices/Inter-SemiBold.ttf', 'images/bandeau-bleu.png', 'images/ondes.svg',
  'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.js'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith(PREFIXE) && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.hostname.endsWith('supabase.co')) return;
  // Réseau d'abord (dernière version, sans le cache HTTP de 10 min), cache si hors ligne.
  event.respondWith(fetch(event.request.url, { cache: 'no-cache' }).then((response) => {
    if (response.ok) {
      const copy = response.clone();
      caches.open(CACHE).then((cache) => cache.put(event.request, copy));
    }
    return response;
  }).catch(() => caches.match(event.request)));
});

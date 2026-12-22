const CACHE_PREFIX = 'nba-edge-shell-'
const CACHE_NAME = CACHE_PREFIX + 'v1'
const BASE_PATH = new URL(self.registration.scope).pathname

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME)
    await cache.addAll([
      BASE_PATH,
      BASE_PATH + 'manifest.webmanifest',
      BASE_PATH + 'icons/icon.svg'
    ])
    await self.skipWaiting()
  })())
})

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys()
    await Promise.all(keys.filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME).map(key => caches.delete(key)))
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (!url.pathname.startsWith(BASE_PATH)) return

  // All APIs and data remain network-only. In particular, never cache auth,
  // Supabase member datasets, predictions, odds, or live/final scores.
  if (/\/(auth|rest|functions)\/v1\//.test(url.pathname) || /\/data\//.test(url.pathname)) return

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetch(request)
        if (response.ok) {
          const cache = await caches.open(CACHE_NAME)
          await cache.put(BASE_PATH, response.clone())
        }
        return response
      } catch {
        return (await caches.match(BASE_PATH)) || Response.error()
      }
    })())
    return
  }

  // Vite's fingerprinted JS/CSS and static app assets are safe to cache.
  if (/\.(?:js|css|svg|png|jpg|jpeg|webp|woff2?)$/i.test(url.pathname) || url.pathname.endsWith('manifest.webmanifest')) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME)
      const cached = await cache.match(request)
      if (cached) return cached
      const response = await fetch(request)
      if (response.ok) await cache.put(request, response.clone())
      return response
    })())
  }
})

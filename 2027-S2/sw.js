/* 報到頁離線快取（V8）：只處理報到頁需要的檔案。有網路時一律用最新版，4 秒內拿不到才用快取，
 * 所以上傳新檔後不必清除快取。不快取報名首頁，也不處理 Google 後端的請求。 */
/* 快取名稱不用 checkin- 開頭：同網域 2027-S1 的報到頁會清除其他 checkin- 開頭的快取 */
const CACHE = 's2-checkin-2027-S2';
const FILES = ['checkin.html', 'checkin.js', 'offline.js', 'common.js', 'config.js', 'style.css', 'vendor/jsQR.js'];
const base = new URL('./', self.location).href;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.indexOf('s2-checkin-') === 0 && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = e.request.url.split(/[?#]/)[0];
  if (e.request.method !== 'GET' || url.indexOf(base) !== 0 || FILES.indexOf(url.slice(base.length)) < 0) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const net = fetch(e.request).then(r => { if (r.ok) e.waitUntil(cache.put(url, r.clone())); return r; });
    net.catch(() => {});
    const saved = await cache.match(url);
    if (!saved) return net;
    return Promise.race([net.catch(() => saved), new Promise(ok => setTimeout(() => ok(saved), 4000))]);
  })());
});

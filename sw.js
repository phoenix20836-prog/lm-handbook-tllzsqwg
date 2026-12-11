/* 流氓手冊 service worker
 *
 * - 手冊外殼（index.html、pwa.js、圖示…）：先用快取立刻開啟，同時在背景向網路確認；
 *   內容有變就存下新版並通知頁面顯示「有新版本」。不再需要手動加 ?v= 。
 * - 音樂（音樂/ 資料夾）：已存在裝置上的直接從快取播放（支援 Range，可拖曳進度）；
 *   還沒存的直接串流，由頁面（pwa.js）在背景整首存起來。
 * - 其他同網域或字型、樣式等資源：先用快取，背景更新。
 *
 * 注意：AUDIO_CACHE 的名稱不要隨便改，改了會清掉使用者已下載的全部音樂。
 */
const SHELL_CACHE = 'lm-shell-v1';
const AUDIO_CACHE = 'lm-audio-v1';
const RUNTIME_CACHE = 'lm-runtime-v1';
const KEEP = [SHELL_CACHE, AUDIO_CACHE, RUNTIME_CACHE];

const SCOPE = new URL(self.registration.scope);
const SHELL_ASSETS = [
  './',
  'pwa.js',
  'manifest.webmanifest',
  'audio-manifest.json',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png'
].map((p) => new URL(p, SCOPE).href);
const SHELL_KEY = SHELL_ASSETS[0];
const AUDIO_PREFIX = new URL('音樂/', SCOPE).href;
const AUDIO_EXT = /\.(mp3|m4a|wav|aac|ogg|flac)$/i;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    await cache.addAll(SHELL_ASSETS.map((u) => new Request(u, { cache: 'reload' })));
    // 第一次安裝直接啟用；之後的新版本等使用者按「更新」。
    if (!self.registration.active) await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names
      .filter((n) => n.startsWith('lm-') && !KEEP.includes(n))
      .map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'skip-waiting') {
    self.skipWaiting();
  } else if (data.type === 'check-update') {
    event.waitUntil(Promise.all(SHELL_ASSETS.map((u) => revalidate(u).catch(() => null))));
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const bare = url.origin + url.pathname;

  if (url.origin === SCOPE.origin && url.pathname.startsWith(SCOPE.pathname)) {
    if (req.mode === 'navigate' || bare === SCOPE.href || bare === new URL('index.html', SCOPE).href) {
      event.respondWith(shell(event, SHELL_KEY));
      return;
    }
    if (SHELL_ASSETS.includes(bare)) {
      event.respondWith(shell(event, bare));
      return;
    }
    if (bare.startsWith(AUDIO_PREFIX) || AUDIO_EXT.test(url.pathname)) {
      event.respondWith(audio(req, bare));
      return;
    }
    if (url.pathname.endsWith('/sw.js')) return;
    event.respondWith(runtime(event, req));
    return;
  }

  // 其他網域：只處理字型、樣式、腳本、圖片，讓離線時版面不跑掉。
  if (['font', 'style', 'script', 'image'].includes(req.destination)) {
    event.respondWith(runtime(event, req));
  }
});

// ---------- 外殼：先快取、背景確認、有變就通知 ----------

async function shell(event, key) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(key);
  const fresh = revalidate(key, cached ? cached.clone() : null);
  if (cached) {
    event.waitUntil(fresh.catch(() => null));
    return cached;
  }
  try {
    return await fresh;
  } catch (e) {
    return new Response('離線中，且這個裝置還沒存過手冊。請連上網路後再開一次。', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
}

const lastNotified = new Map();

async function revalidate(key, cached) {
  const res = await fetch(key, { cache: 'no-cache' });
  if (!res.ok || res.status !== 200) return res;
  const cache = await caches.open(SHELL_CACHE);
  if (cached === undefined) cached = await cache.match(key);
  // cached 為 null 表示呼叫端確認過快取裡沒有
  const body = await res.clone().arrayBuffer();
  const newHash = await digest(body);
  if (cached) {
    const oldHash = await digest(await cached.clone().arrayBuffer());
    if (oldHash === newHash) return res;
    await cache.put(key, res.clone());
    if (lastNotified.get(key) !== newHash) {
      lastNotified.set(key, newHash);
      await notify({ type: 'update-available', asset: key });
    }
  } else {
    await cache.put(key, res.clone());
  }
  return res;
}

async function digest(buf) {
  const h = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function notify(msg) {
  const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  list.forEach((c) => c.postMessage(msg));
}

// ---------- 音樂：快取有就從快取播（含 Range），沒有就直接串流 ----------

async function audio(req, bare) {
  const cache = await caches.open(AUDIO_CACHE);
  const cached = await cache.match(bare);
  if (!cached) return fetch(req);
  return rangeResponse(cached, req.headers.get('range'), bare);
}

const TYPES = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac' };

function audioType(res, url) {
  const t = res.headers.get('content-type');
  if (t && t.startsWith('audio/')) return t;
  const ext = (url.match(AUDIO_EXT) || [])[1];
  return (ext && TYPES[ext.toLowerCase()]) || t || 'application/octet-stream';
}

async function rangeResponse(res, range, url) {
  const blob = await res.blob();
  const size = blob.size;
  const type = audioType(res, url);
  const base = { 'Content-Type': type, 'Accept-Ranges': 'bytes' };
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!m || (m[1] === '' && m[2] === '')) {
    return new Response(blob, { status: 200, headers: { ...base, 'Content-Length': String(size) } });
  }
  let start;
  let end;
  if (m[1] === '') {
    start = Math.max(0, size - parseInt(m[2], 10));
    end = size - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
  }
  if (start >= size || start > end) {
    return new Response(null, { status: 416, headers: { ...base, 'Content-Range': `bytes */${size}` } });
  }
  return new Response(blob.slice(start, end + 1), {
    status: 206,
    statusText: 'Partial Content',
    headers: { ...base, 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${size}` }
  });
}

// ---------- 其他資源：先快取、背景更新 ----------

async function runtime(event, req) {
  const cache = await caches.open(RUNTIME_CACHE);
  const cached = await cache.match(req);
  const fresh = fetch(req).then(async (res) => {
    if (res.ok || (res.type === 'opaque' && req.destination === 'style')) {
      await cache.put(req, res.clone());
    }
    return res;
  });
  if (cached) {
    event.waitUntil(fresh.catch(() => null));
    return cached;
  }
  return fresh;
}

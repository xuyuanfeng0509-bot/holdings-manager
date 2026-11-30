/* Service Worker：版本化资源缓存优先，页面网络优先 v5
 *
 * 为什么改：以前所有 html/js/css 都用 cache:"reload" 强制走网络，
 * 每次打开都要重下 app.js(310KB) + app.css(44KB) + SDK(70KB)，
 * 加上 760KB 的历史净值，首屏要等一兆多。
 * 现在：带 ?v= 的资源是“部署才会变”的不可变文件（部署时版本号会变，
 * URL 自然换掉），所以缓存优先；只有 index.html 走网络优先，保证改完立刻能看见。
 */
const CACHE = "holdings-v6";

self.addEventListener("install", (e) => {
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;        // 东财等外部请求不拦
  if (url.pathname.includes("/.cloud/")) return;     // 云接口不缓存
  if (/version\.json$/.test(url.pathname)) return;   // 版本检查必须走网络

  const isDoc = req.mode === "navigate" || /\.html?$/.test(url.pathname);
  const versioned = /[?&]v=/.test(url.search);        // 带版本号的静态资源

  /* 静态资源：缓存里有就直接用，没有才发请求并存起来 */
  if (versioned || !isDoc) {
    e.respondWith((async () => {
      const hit = await caches.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res && res.ok) caches.open(CACHE).then((c) => c.put(req, res.clone())).catch(() => {});
      return res;
    })().catch(() => caches.match(req, { ignoreSearch: true })));
    return;
  }

  /* 页面本身：网络优先，断网/超时才用缓存 */
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) caches.open(CACHE).then((c) => c.put(req, res.clone())).catch(() => {});
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true })
        .then((r) => r || caches.match("index.html", { ignoreSearch: true })))
  );
});

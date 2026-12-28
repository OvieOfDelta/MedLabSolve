const CACHE = 'medlab-v1';
const FB = 'https://www.gstatic.com/firebasejs/11.4.0/';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'install.js', 'questions.json',
    'manifest.json', 'photo.jpg',
    FB + 'firebase-app.js', FB + 'firebase-auth.js',
    FB + 'firebase-firestore.js', FB + 'firebase-app-check.js'];

self.addEventListener('install', function(e) {
    e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', function(e) {
    e.waitUntil(caches.keys()
        .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
        .then(() => self.clients.claim()));
});

self.addEventListener('fetch', function(e) {
    const req = e.request;
    const own = new URL(req.url).origin === location.origin;
    if (req.method !== 'GET' || !(own || req.url.startsWith(FB))) return;

    // Network first, so your updates reach students; saved copy when offline
    e.respondWith(fetch(req).then(function(res) {
        if (res.ok) {
            const copy = res.clone();
            e.waitUntil(caches.open(CACHE).then(c => c.put(req, copy)));
        }
        return res;
    }).catch(() => caches.match(req, { ignoreSearch: true })
        .then(hit => hit || (req.mode === 'navigate' ? caches.match('index.html') : Response.error()))));
});

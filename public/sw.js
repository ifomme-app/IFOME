// Service worker do IFOMME.
// Não guarda dados nem telas antigas: tudo vem da internet, como no site.
// Só guarda a página "sem internet", para o app instalado não abrir em branco.
const CACHE = "ifomme-v1";
const OFFLINE = "/offline";

self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    const r = await fetch(OFFLINE, { cache: "reload" });
    if (!r.ok) throw new Error("offline " + r.status);
    // Resposta redirecionada não pode servir uma navegação: guarda uma cópia limpa.
    await c.put(OFFLINE, r.redirected ? new Response(await r.blob(), { headers: r.headers }) : r);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (e) => {
  if (e.request.mode !== "navigate") return;
  e.respondWith(fetch(e.request).catch(() => caches.match(OFFLINE)));
});

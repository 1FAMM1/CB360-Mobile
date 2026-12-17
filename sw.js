    /* =========================================================
    CB360 Mobile - Complete Service Worker
    v6.8.0 - Rede fraca: a abertura da app espera no máximo ~3 s pela rede; depois abre com a versão guardada
    e continua a descarregar a nova por trás. Se a nova for diferente, avisa a app (NEW_VERSION_READY)
    para mostrar "Nova versão disponível · Atualizar".
    v6.7.0 - Fontes (Inter e ícones Material) guardadas numa cache própria: sem rede os ícones continuam a aparecer
    (consulta das escalas sem rede). A cache das fontes não é apagada quando muda a versão.
    v6.6.0 - Cada envio traz um id (nid); o servidor envia 2 cópias e a 2.ª substitui a 1.ª em silêncio
    (no Xiaomi a 1.ª perdia-se quando o Chrome estava a dormir).
    v6.5.0 - Etiqueta por conversa/aviso: avisos seguidos já não se substituem.
    v6.4.0 - Avisos com página: abre a página indicada (trocas, férias, eventos, escalas).
    v6.3.0 - Notificações do chat: abre a conversa certa no shell (app aberta ou fechada);
    ignora chats "ativos" de páginas que já não existem.
    v6.1.0 - App num único index.html (todas as páginas embebidas).
    Navegações (index.html) vão primeiro à rede e só usam a cache offline,
    para que uma nova versão chegue sempre sem ser preciso limpar dados.
    v5.7.2 - Fix: catch() do fetch handler já não deixa a
    promise resolver para undefined (Failed to convert value
    to 'Response'); devolve sempre um Response válido, com
    fallback para index.html em navegações offline.
    ========================================================= */
    const CACHE_NAME = 'cb360-cache-v6.8.0';
    const NAV_TIMEOUT_MS = 3000;
    const FONTS_CACHE = 'cb360-fonts-v1';
    const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];
    const ASSETS_TO_CACHE = ['/', '/index.html', '/manifest.json'];
    let activeChats = new Map();
    /* ids de notificações já mostradas (o servidor envia cada aviso 2x por causa de telemóveis que adormecem o Chrome) */
    const seenNids = new Map();
    self.addEventListener('install', (event) => {
      self.skipWaiting();
      event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => {
          return cache.addAll(ASSETS_TO_CACHE);
        })
      );
    });
    self.addEventListener('activate', (event) => {
      event.waitUntil(
        Promise.all([
          clients.claim(),
          caches.keys().then((cacheNames) => {
            return Promise.all(
              cacheNames.map((cache) => {
                if (cache !== CACHE_NAME && cache !== FONTS_CACHE) {
                  return caches.delete(cache);
                }
              })
            );
          })
        ])
      );
    });
    self.addEventListener('fetch', (event) => {
      if (event.request.method !== 'GET') {
        return;
      }
      if (event.request.mode === 'navigate') {
        event.respondWith((async () => {
          const cache = await caches.open(CACHE_NAME);
          const cached = await cache.match('/index.html');
          const network = fetch(event.request).then((res) => {
            if (res && res.status === 200) {
              const copy = res.clone();
              const put = cache.put('/index.html', copy); try { event.waitUntil(put); } catch (_) {}
            }
            return res;
          });
          if (!cached) {
            /* primeira abertura (sem cópia): só a rede serve */
            return network.catch(() => new Response('Sem ligação à rede e sem versão em cache.',
              { status: 503, statusText: 'Service Unavailable', headers: { 'Content-Type': 'text/plain; charset=utf-8' } }));
          }
          let timedOut = false;
          const timer = new Promise((resolve) => setTimeout(() => { timedOut = true; resolve(null); }, NAV_TIMEOUT_MS));
          const winner = await Promise.race([network.catch(() => null), timer]);
          if (winner && winner.status === 200) return winner;
          /* rede lenta ou em falha: abre já com a cópia; se a rede ainda trouxer uma versão diferente, avisa a app */
          if (timedOut) {
            event.waitUntil(network.then(async (res) => {
              const a = cached.headers.get('etag'), b = res && res.headers.get('etag');
              if (!res || res.status !== 200 || !a || !b || a === b) return;
              const id = event.resultingClientId || event.clientId;
              const c = id ? await self.clients.get(id) : null;
              if (c) c.postMessage({ type: 'NEW_VERSION_READY' });
            }).catch(() => {}));
          }
          return cached;
        })());
        return;
      }
      /* fontes: responde da cache e atualiza em segundo plano; sem cache vai à rede e guarda */
      if (FONT_HOSTS.includes(new URL(event.request.url).hostname)) {
        event.respondWith(
          caches.open(FONTS_CACHE).then((cache) => cache.match(event.request).then((cached) => {
            const net = fetch(event.request).then((res) => {
              if (res && (res.ok || res.type === 'opaque')) cache.put(event.request, res.clone());
              return res;
            }).catch(() => cached || new Response('', { status: 504, statusText: 'Gateway Timeout' }));
            return cached || net;
          }))
        );
        return;
      }
      if (new URL(event.request.url).pathname === '/manifest.json') {
        event.respondWith(
          fetch(event.request).catch(() => caches.match(event.request))
        );
        return;
      }
      if (event.request.url.includes(self.location.origin)) {
        event.respondWith(
          caches.match(event.request).then((cachedResponse) => {
            if (cachedResponse) {
              return cachedResponse;
            }
            return fetch(event.request).then((networkResponse) => {
              if (networkResponse && networkResponse.status === 200) {
                const responseToCache = networkResponse.clone();
                caches.open(CACHE_NAME).then((cache) => {
                  cache.put(event.request, responseToCache);
                });
              }
              return networkResponse;
            }).catch(() => {
              if (event.request.mode === 'navigate') {
                return caches.match('/index.html').then((fallback) => {
                  return fallback || new Response(
                    'Sem ligação à rede e sem versão em cache desta página.',
                    {
                      status: 503,
                      statusText: 'Service Unavailable',
                      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
                    }
                  );
                });
              }
              return new Response('', {
                status: 504,
                statusText: 'Gateway Timeout'
              });
            });
          })
        );
      }
    });
    self.addEventListener('message', (event) => {
      if (event.data && event.data.type === 'SET_ACTIVE_CHAT') {
        activeChats.set(event.source.id, String(event.data.chatId));
      }  
      if (event.data && event.data.type === 'CLEAR_ACTIVE_CHAT') {
        activeChats.delete(event.source.id);
      }  
      if (event.data && event.data.type === 'CLEANUP') {
        activeChats.clear();
      }
    });
    self.addEventListener('push', function(event) {
      let data = { title: 'CB360 Mobile', message: 'Nova atualização no sistema!' };
      try {
        if (event.data) {
          data = event.data.json();
        }
      } catch (err) {
        data.message = event.data.text();
      }
      const chatNint = String(data.chatNint || data.chatId || '');
      const options = {
        body: data.message || data.body || 'Tens uma nova mensagem.',
        icon: '/icon-192.png',
        vibrate: [200, 100, 200, 100, 200],
        data: {
          url: data.url || '/',
          chatNint: chatNint,
          pagina: /^[A-Za-z0-9_]{1,40}$/.test(String(data.pagina || '')) ? String(data.pagina) : ''
        },
        /* cada envio tem um id (nid): a 2.ª cópia substitui a 1.ª em silêncio; envios diferentes nunca se substituem */
        tag: 'cb360-' + (/^[A-Za-z0-9_-]{6,64}$/.test(String(data.nid || '')) ? String(data.nid) : (Date.now() + '-' + Math.random().toString(36).slice(2, 8))),
        renotify: false
      };
      const nid = String(data.nid || '');
      if (nid) {
        const now = Date.now();
        for (const [k, t] of seenNids) if (now - t > 5 * 60 * 1000) seenNids.delete(k);
        if (seenNids.has(nid)) options.silent = true;   // cópia repetida: não volta a tocar
        seenNids.set(nid, now);
      }
      event.waitUntil((async () => {
        if (chatNint) {
          // esquece chats "ativos" de páginas que já não existem (ex.: iframe do chat removida pelo shell)
          const live = new Set((await clients.matchAll({ type: 'window', includeUncontrolled: true })).map(c => c.id));
          for (const id of Array.from(activeChats.keys())) {
            if (!live.has(id)) activeChats.delete(id);
          }
          if (Array.from(activeChats.values()).map(String).includes(chatNint)) return;
        }
        await self.registration.showNotification(data.title || 'CB360 Mobile', options);
      })());
    });
    self.addEventListener('notificationclick', function(event) {
      event.notification.close();
      event.waitUntil(
        clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
          for (const client of clientList) {
            if (client.url.includes(self.location.origin) && 'focus' in client) {
              if (event.notification.data.chatNint) {
                client.postMessage({
                  type: 'OPEN_CHAT',
                  chatNint: event.notification.data.chatNint
                });
              } else if (event.notification.data.pagina) {
                client.postMessage({ type: 'OPEN_PAGE', pagina: event.notification.data.pagina });
              }
              return client.focus();
            }
          }
          if (clients.openWindow) {
            // app fechada: abre o shell e diz-lhe qual a conversa a abrir
            const nint = event.notification.data.chatNint;
            const pagina = event.notification.data.pagina;
            return clients.openWindow(
              nint ? '/?openChat=' + encodeURIComponent(nint)
                   : (pagina ? '/?abrir=' + encodeURIComponent(pagina) : (event.notification.data.url || '/'))
            );
          }
        })
      );
    });

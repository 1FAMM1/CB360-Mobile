    /* Pré-visualização de links do chat (Mobile e Online): devolve título, descrição, imagem e site de uma página.
       Só para sessões válidas (cb360_whoami). Proteções: só http/https nas portas normais, nunca endereços internos
       (verifica o IP de cada salto, até 3 redirecionamentos), 5 s de limite e no máximo 512 KB lidos. */
    import { lookup } from 'dns/promises';
    import net from 'net';
    async function whoami(token) {
      if (!token) return null;
      try {
        const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/rpc/cb360_whoami`, {
          method: 'POST',
          headers: {apikey: process.env.SUPABASE_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
          body: '{}'
        });
        if (!r.ok) return null;
        const c = await r.json();
        return c && c.role === 'authenticated' && c.corp_oper_nr && c.n_int ? c : null;
      } catch {
        return null;
      }
    }
    /* endereços que nunca se visitam: locais, privados, link-local (metadados da nuvem), multicast e reservados */
    function privateIp(ip) {
      if (net.isIPv4(ip)) {
        const [a, b] = ip.split('.').map(Number);
        return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
          || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
      }
      const v = ip.toLowerCase();
      if (v.startsWith('::ffff:')) return privateIp(v.slice(7));
      return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe8') || v.startsWith('fe9')
        || v.startsWith('fea') || v.startsWith('feb') || v.startsWith('ff');
    }
    async function safeUrl(raw) {
      let u;
      try { u = new URL(raw); } catch { return null; }
      if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
      if (u.port && !['80', '443'].includes(u.port)) return null;
      const host = u.hostname.replace(/^\[|\]$/g, '');
      if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return null;
      try {
        const ips = net.isIP(host) ? [{address: host}] : await lookup(host, {all: true});
        if (!ips.length || ips.some(x => privateIp(x.address))) return null;
      } catch { return null; }
      return u;
    }
    const decode = s => String(s || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/\s+/g, ' ').trim();
    function meta(html, names) {
      for (const n of names) {
        const re = new RegExp(`<meta[^>]+(?:property|name)=["']${n}["'][^>]*>`, 'i');
        const tag = html.match(re)?.[0];
        const c = tag && tag.match(/content=["']([^"']*)["']/i)?.[1];
        if (c) return decode(c);
      }
      return '';
    }
    export default async function handler(req, res) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      if (req.method === 'OPTIONS') return res.status(200).end();
      res.setHeader('Content-Type', 'application/json');
      if (req.method !== 'POST') return res.status(405).json({error: 'Método não permitido'});
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!(await whoami(token))) return res.status(401).json({error: 'Sessão inválida'});
      let u = await safeUrl(String((req.body || {}).url || '').slice(0, 2000));
      if (!u) return res.status(400).json({error: 'Endereço inválido'});
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 5000);
      try {
        let r;
        for (let hop = 0; hop <= 3; hop++) {
          r = await fetch(u, {redirect: 'manual', signal: ctl.signal,
                              headers: {'User-Agent': 'Mozilla/5.0 (compatible; CB360-LinkPreview/1.0)', 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'pt-PT,pt;q=0.9,en;q=0.6'}});
          if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
            u = await safeUrl(new URL(r.headers.get('location'), u).toString());
            if (!u) return res.status(400).json({error: 'Redirecionamento inválido'});
            continue;
          }
          break;
        }
        if (!r || !r.ok || !/text\/html|application\/xhtml/i.test(r.headers.get('content-type') || '')) return res.status(200).json({url: u.toString()});
        /* lê no máximo 512 KB (o <head> chega e sobra) */
        const reader = r.body.getReader(), chunks = [];
        let size = 0;
        while (size < 512 * 1024) {
          const {done, value} = await reader.read();
          if (done) break;
          chunks.push(value); size += value.length;
          if (Buffer.concat(chunks).toString('utf8').includes('</head>')) break;
        }
        try { await reader.cancel(); } catch {}
        const html = Buffer.concat(chunks).toString('utf8');
        const title = meta(html, ['og:title', 'twitter:title']) || decode(html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]);
        const description = meta(html, ['og:description', 'twitter:description', 'description']);
        let image = meta(html, ['og:image:secure_url', 'og:image', 'twitter:image']);
        try { image = image ? new URL(image, u).toString() : ''; } catch { image = ''; }
        if (!/^https:\/\//i.test(image)) image = '';   /* só imagens https (o chat corre em https) */
        const site = meta(html, ['og:site_name']) || u.hostname.replace(/^www\./, '');
        return res.status(200).json({url: u.toString(), title: title.slice(0, 200), description: description.slice(0, 300), image: image.slice(0, 1000), site: site.slice(0, 80)});
      } catch (e) {
        return res.status(200).json({url: u.toString()});
      } finally {
        clearTimeout(timer);
      }
    }

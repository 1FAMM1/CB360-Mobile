    /* Perigo de Incêndio Rural (IPMA) para a página Análise de Perigo da Mobile.
       Lê a página pública do IPMA (a mesma que o painel do Online usa), encontra o concelho pedido
       e devolve só o necessário: nível de perigo, temperatura e humidade mín./máx., vento, precipitação
       e o centro do concelho (para a meteorologia quando a corporação não tem coordenadas).
       Só para sessões válidas (cb360_whoami). A página do IPMA fica em memória 10 minutos. */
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
    const IPMA_PAGE = 'https://www.ipma.pt/pt/riscoincendio/';
    const CACHE_MS = 10 * 60 * 1000;
    let cache = null;   /* {at, conc: [{dico, name, district, cx, cy}], day} */
    const norm = t => String(t == null ? '' : t).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
    /* lê o objeto JSON que começa no primeiro '{' depois de "from" (respeita textos entre aspas) */
    function jsonFrom(html, from) {
      const begin = html.indexOf('{', from);
      if (begin < 0) return null;
      let depth = 0, string = false, escape = false, pos = begin;
      for (; pos < html.length; pos++) {
        const c = html[pos];
        if (string) { if (escape) escape = false; else if (c === '\\') escape = true; else if (c === '"') string = false; continue; }
        if (c === '"') string = true;
        else if (c === '{') depth++;
        else if (c === '}') { depth--; if (depth === 0) { pos++; break; } }
      }
      return depth === 0 ? JSON.parse(html.substring(begin, pos)) : null;
    }
    /* concelhos do desenho do IPMA (var concPT): código, nome, distrito e centro */
    function parseConcelhos(html) {
      const at = html.indexOf('var concPT');
      const fc = at < 0 ? null : jsonFrom(html, at);
      if (!fc || !Array.isArray(fc.features)) return [];
      return fc.features.map(f => {
        const pr = f.properties || {}, g = f.geometry || {};
        const polys = g.type === 'MultiPolygon' ? g.coordinates : g.type === 'Polygon' ? [g.coordinates] : [];
        let sx = 0, sy = 0, n = 0;
        polys.forEach(p => (p || []).forEach(ring => (ring || []).forEach(pt => { sx += Number(pt[0]); sy += Number(pt[1]); n++; })));
        return {dico: String(pr.DICO || ''), name: String(pr.Concelho || ''), district: String(pr.Distrito || ''), cx: n ? sx / n : null, cy: n ? sy / n : null};
      }).filter(c => c.dico);
    }
    /* previsão de hoje: rcmF[0] */
    function parseToday(html) {
      const m = /rcmF\[0\]\s*=/.exec(html);
      return m ? jsonFrom(html, m.index + m[0].length) : null;
    }
    async function ipma() {
      if (cache && Date.now() - cache.at < CACHE_MS) return cache;
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 8000);
      try {
        const r = await fetch(IPMA_PAGE, {signal: ctl.signal, headers: {'User-Agent': 'Mozilla/5.0', 'Accept': 'text/html'}});
        if (!r.ok) throw new Error('IPMA HTTP ' + r.status);
        const html = await r.text();
        const conc = parseConcelhos(html), day = parseToday(html);
        if (!conc.length || !day || !day.local) throw new Error('Página do IPMA sem dados');
        cache = {at: Date.now(), conc, day};
        return cache;
      } finally {
        clearTimeout(timer);
      }
    }
    const WIND = ['Variável', 'Fraco', 'Moderado', 'Forte', 'Muito Forte'];
    const PRECIP = ['S/Precip.', 'Fraca', 'Moderada', 'Forte'];
    const LEVELS = ['Reduzido', 'Moderado', 'Elevado', 'Muito Elevado', 'Máximo'];
    const val = v => (v === null || v === undefined || v === '' || Number(v) === -99) ? null : v;
    export default async function handler(req, res) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      if (req.method === 'OPTIONS') return res.status(200).end();
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      if (req.method !== 'POST') return res.status(405).json({error: 'Método não permitido'});
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!(await whoami(token))) return res.status(401).json({error: 'Sessão inválida'});
      const council = String((req.body || {}).council || '').slice(0, 80), district = String((req.body || {}).district || '').slice(0, 80);
      if (!council.trim()) return res.status(400).json({error: 'A corporação não tem o concelho preenchido.'});
      try {
        const {conc, day} = await ipma();
        const nc = norm(council), nd = norm(district);
        let c = conc.find(x => norm(x.name) === nc && (!nd || norm(x.district) === nd));
        if (!c) { const same = conc.filter(x => norm(x.name) === nc); if (same.length === 1) c = same[0]; }
        if (!c) return res.status(404).json({error: `O concelho "${council}" não foi encontrado nos dados do IPMA.`});
        const d = (day.local[c.dico] || {}).data || {};
        const rcm = Number.isFinite(Number(val(d.rcm))) ? Math.max(1, Math.min(5, Number(d.rcm))) : null;
        return res.status(200).json({
          council: c.name, district: c.district, lat: c.cy, lng: c.cx,
          level: rcm === null ? null : rcm - 1, levelName: rcm === null ? null : LEVELS[rcm - 1],
          tMin: val(d.tMin), tMax: val(d.tMax), hrMin: val(d.hrMin), hrMax: val(d.hrMax),
          wind: val(d.ff_int_id) === null ? null : (WIND[d.ff_int_id] || null) + (d.ff_dir_id ? ' - ' + d.ff_dir_id : ''),
          precipitation: val(d.rr_id) === null ? null : (PRECIP[d.rr_id] || null),
          forecastDate: day.dataPrev || null,
          checkedAt: new Date(cache.at).toISOString()
        });
      } catch (e) {
        console.error('[ipmaFireRisk]', e);
        return res.status(502).json({error: 'Sem dados do IPMA de momento.'});
      }
    }

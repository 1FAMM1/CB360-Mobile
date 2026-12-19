        import webpush from 'web-push';
    import { createClient } from '@supabase/supabase-js';
    import ws from 'ws';
    import { randomUUID } from 'crypto';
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
    export default async function handler(req, res) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      if (req.method === 'OPTIONS') return res.status(200).end();
      res.setHeader('Content-Type', 'application/json');
      if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido' });
      if (!process.env.SUPABASE_SERVICE_KEY) {
        console.error('Falta a variável SUPABASE_SERVICE_KEY no Vercel');
        return res.status(500).json({ error: 'Configuração em falta' });
      }
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const claims = await whoami(token);
      if (!claims) return res.status(401).json({ error: 'Sessão inválida' });
      const corp = String(claims.corp_oper_nr);
      const senderNint = String(claims.n_int);
      const body = req.body || {};
      const recipient = String(body.recipient_nint ?? '').trim();
      const senderName = String(body.sender_name ?? '').slice(0, 80);
      const messageText = String(body.message_text ?? '').slice(0, 500);
      if (!recipient || !messageText) return res.status(400).json({ error: 'Pedido inválido' });
      const isGroup = /^g\d{1,12}$/.test(recipient);   /* grupo do chat: 'g' + id */
      if (recipient !== 'geral' && !isGroup && !/^\d{1,6}$/.test(recipient)) return res.status(400).json({ error: 'Destinatário inválido' });
      /* grupo: a lista de quem avisar vem do Supabase com o token de quem envia
         (confirma que é membro; tira quem enviou, a Central e quem silenciou o grupo) */
      let groupTargets = null, groupName = '';
      if (isGroup) {
        try {
          const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/rpc/cb360_chat_group_push_targets`, {
            method: 'POST',
            headers: {apikey: process.env.SUPABASE_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
            /* @menções: quem foi mencionado recebe mesmo com o grupo silenciado (SQL 109) */
            body: JSON.stringify({p_ref: recipient, p_as_central: String(body.chat_as || '') === 'central',
                                  p_mentions: Array.isArray(body.mentions) ? body.mentions.map(String).filter(x => /^\d{1,6}$/.test(x)).slice(0, 100) : null})
          });
          if (!r.ok) return res.status(403).json({ error: 'Sem acesso a este grupo' });
          const rows = await r.json();
          groupTargets = (rows || []).map(x => parseInt(x.n_int, 10)).filter(n => Number.isFinite(n));
          groupName = String(rows?.[0]?.group_name || '').slice(0, 60);
        } catch {
          return res.status(500).json({ error: 'Erro ao obter os membros do grupo' });
        }
        if (!groupTargets.length) return res.status(200).json({ success: true, info: 'Ninguém a avisar no grupo.' });
      }
      webpush.setVapidDetails(
        'mailto:fmartins.ahbfaro@gmail.com',
        process.env.VAPID_PUBLIC_KEY,
        process.env.VAPID_PRIVATE_KEY
      );
      const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
        realtime: { transport: ws }
      });    
      try {
        let query = supabase
          .from('user_push_subscriptions')
          .select('endpoint, auth, p256dh')
          .eq('corp_oper_nr', corp);
        const isAviso = String(body.tipo || '') === 'aviso';
        /* Conta da Central (9999): só recebe os avisos enviados diretamente a ela (estados dos veículos,
           atualizações do terreno, composição DECIR). Fica fora dos avisos gerais (comunicados, eventos, POSIT...)
           e do chat, porque é a própria SALOC que os emite. */
        const CENTRAL_N = 9999;
        if (/^0*9999$/.test(recipient) && !isAviso) {
          return res.status(200).json({ success: true, info: 'A Central não recebe mensagens do chat por notificação.' });
        }
        if (recipient === 'geral') {
          query = query.neq('n_int', CENTRAL_N);
          if (!isAviso) query = query.neq('n_int', parseInt(senderNint, 10));
        } else if (isGroup) {
          query = query.in('n_int', groupTargets);
        } else {
          query = query.eq('n_int', parseInt(recipient, 10));
        }    
        /* silenciados (SQL 119: muted_until vazio = sempre; já passado = não conta), nas privadas e no Geral.
           Os grupos já vêm filtrados do Supabase. As mensagens da Central (saídas INEM) e os avisos chegam sempre. */
        const k0 = v => String(v ?? '').replace(/^0+/, '');
        const fromCentral = String(body.chat_as || '') === 'central' || k0(senderNint) === '9999';
        const stillMuted = m => !m.muted_until || new Date(m.muted_until).getTime() > Date.now();
        if (!isAviso && !fromCentral && !isGroup) {
          if (recipient === 'geral') {
            const { data: mutes } = await supabase.from('user_mutes').select('muter_nint, muted_until').eq('corp_oper_nr', corp).eq('muted_nint', 'geral');
            const off = (mutes || []).filter(stillMuted).map(m => parseInt(m.muter_nint, 10)).filter(n => Number.isFinite(n));
            if (off.length) query = query.not('n_int', 'in', `(${off.join(',')})`);
          } else {
            const me = k0(senderNint), variants = [...new Set([me, me.padStart(2, '0'), me.padStart(3, '0'), me.padStart(4, '0')])];
            const { data: mutes } = await supabase.from('user_mutes').select('muter_nint, muted_until').eq('corp_oper_nr', corp).in('muted_nint', variants);
            if ((mutes || []).some(m => k0(m.muter_nint) === k0(recipient) && stillMuted(m))) {
              return res.status(200).json({ success: true, info: 'Conversa silenciada por quem recebe.' });
            }
          }
        }
        const { data: subs, error } = await query;
        if (error) throw error;
        if (!subs || subs.length === 0) {
          return res.status(200).json({ success: true, info: 'Nenhum dispositivo encontrado.' });
        }
        const pagina = /^[A-Za-z0-9_]{1,40}$/.test(String(body.pagina || '')) ? String(body.pagina) : '';
        /* mensagens enviadas em nome da Central (saídas INEM do WSMS): ao tocar, abre a conversa com a Central (9999), não com o OPTEL */
        const asCentral = String(body.chat_as || '') === 'central';
        const chatNint = isAviso ? '' : (recipient === 'geral' || isGroup ? recipient : (asCentral ? '9999' : senderNint));
        const nid = randomUUID().replace(/-/g, '');
        const payload = JSON.stringify(isAviso
          ? { nid, title: senderName || 'CB360 Mobile', message: messageText, pagina, url: pagina ? `/?abrir=${pagina}` : '/' }
          : { nid,
              title: recipient === 'geral' ? `Geral: ${senderName}` : (isGroup ? `${groupName || 'Grupo'}: ${asCentral ? 'Central' : senderName}` : senderName),
              message: messageText,
              chatId: chatNint,
              chatNint: chatNint,
              url: `/?openChat=${encodeURIComponent(chatNint)}`
            });
        let enviados = 0;
        const gone = new Set();
        /* iPhone (Apple Push): a entrega é fiável e o iOS não junta as duas cópias numa só (ficavam 2 notificações),
           por isso a 2.ª cópia só vai para os outros (Android/Chrome, que podem estar a dormir) */
        const isApple = d => /(^|\.)push\.apple\.com\//i.test(String(d.endpoint || '').replace(/^https?:\/\//, ''));
        const sendAll = (count) => Promise.all(subs.filter(d => !gone.has(d.endpoint) && (count || !isApple(d))).map(d =>
          webpush.sendNotification(
            { endpoint: d.endpoint, keys: { auth: d.auth, p256dh: d.p256dh } },
            payload,
            { TTL: 60 * 60 * 24, urgency: 'high' }
          )
            .then(() => { if (count) enviados++; })
            .catch(async err => {
              if (err && (err.statusCode === 404 || err.statusCode === 410)) {
                gone.add(d.endpoint);
                await supabase.from('user_push_subscriptions').delete().eq('endpoint', d.endpoint);
              } else {
                console.error('Falha ao enviar para um dispositivo:', err && err.statusCode);
              }
            })
        ));
        await sendAll(true);
        await new Promise(r => setTimeout(r, 4000));
        await sendAll(false);
        return res.status(200).json({ success: true, total_enviados: enviados });
      } catch (err) {
        console.error('Erro na API de Push:', err);
        return res.status(500).json({ error: 'Erro ao enviar notificação' });
      }
    }


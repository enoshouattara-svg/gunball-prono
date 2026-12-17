// Gunball Prono AI — relais vers Gemini (Cloudflare Worker).
// La clé Gemini n'est JAMAIS dans ce fichier : elle est rangée dans le secret GEMINI_KEY du Worker.
const ALLOWED = ['https://enoshouattara-svg.github.io'];
const API = 'https://generativelanguage.googleapis.com/v1beta';
let MODELS = null; // modèles Gemini disponibles pour la clé, du meilleur au plus léger
let BEST = 0;
let GROQ_MODELS = null;
async function listGroq(key) {
  if (GROQ_MODELS) return GROQ_MODELS;
  const r = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: 'Bearer ' + key } });
  const d = await r.json().catch(() => ({}));
  const ids = (d.data || []).map(m => m.id).filter(id => !/whisper|tts|guard|embed|vision|orpheus|playai|compound/i.test(id));
  const pref = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'llama-3.3-70b-versatile', 'moonshotai/kimi-k2-instruct', 'qwen/qwen3-32b', 'llama-3.1-8b-instant'];
  GROQ_MODELS = [...pref.filter(x => ids.includes(x)), ...ids.filter(x => !pref.includes(x))].slice(0, 4);
  if (!GROQ_MODELS.length) GROQ_MODELS = ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile'];
  return GROQ_MODELS;
}
let NO_WEB_UNTIL = 0; // la recherche web gratuite est souvent refusée : on évite de la réessayer à chaque question

async function listModels(key) {
  if (MODELS) return MODELS;
  const r = await fetch(`${API}/models?pageSize=200`, { headers: { 'x-goog-api-key': key } });
  const d = await r.json().catch(() => ({}));
  const names = (d.models || [])
    .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => String(m.name || '').replace('models/', ''))
    .filter(n => /^gemini/.test(n) && !/image|tts|live|audio|embed|thinking|exp|robotics|computer/.test(n));
  const ver = n => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
  const rank = n => (/-flash$/.test(n) ? 0 : /flash-lite$/.test(n) ? 1 : /latest$/.test(n) ? 2 : /flash/.test(n) ? 3 : 4);
  const sorted = names.sort((a, b) => rank(a) - rank(b) || ver(b) - ver(a));
  MODELS = sorted.length ? sorted.slice(0, 6) : ['gemini-flash-latest', 'gemini-flash-lite-latest'];
  return MODELS;
}

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': ALLOWED.includes(origin) ? origin : ALLOWED[0],
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
}
const json = (obj, status, h) => new Response(JSON.stringify(obj), { status, headers: { ...h, 'Content-Type': 'application/json' } });


// ===== Base de données (bilan public, résultats, défis) dans Cloudflare KV =====
const COLS = ['public', 'results', 'contest'];
const sha = async t => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].map(b => b.toString(16).padStart(2, '0')).join('');
const okId = v => typeof v === 'string' && /^[\w-]{1,80}$/.test(v);

async function handleDb(body, env, h) {
  if (!env.DB) return json({ error: 'base absente' }, 500, h);
  const owner = !!(env.OWNER_CODE && typeof body.code === 'string' && body.code === env.OWNER_CODE);
  if (body.op === 'whoami') return json({ owner }, 200, h);
  if (body.op === 'setkey') {
    if (!owner) return json({ error: 'organisateur seulement' }, 403, h);
    const k = String(body.key || '').trim();
    if (!/^gsk_[A-Za-z0-9]{20,}$/.test(k)) return json({ error: 'Ce n\'est pas une clé Groq (elle commence par gsk_).' }, 400, h);
    const t = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: 'Bearer ' + k } });
    if (!t.ok) return json({ error: 'Groq refuse cette clé (code ' + t.status + ').' }, 400, h);
    await env.DB.put('cfg/groq', k); GROQ_MODELS = null;
    return json({ ok: true }, 200, h);
  }
  if (body.op === 'keystatus') return json({ groq: !!(env.GROQ_KEY || await env.DB.get('cfg/groq')) }, 200, h);
  if (body.op === 'list') {
    if (!COLS.includes(body.col)) return json({ error: 'collection inconnue' }, 400, h);
    const docs = [];
    let cursor;
    do {
      const l = await env.DB.list({ prefix: body.col + '/', cursor });
      const vals = await Promise.all(l.keys.map(k => env.DB.get(k.name, 'json')));
      vals.forEach(v => v && docs.push(v));
      cursor = l.list_complete ? null : l.cursor;
    } while (cursor && docs.length < 2000);
    return json({ docs }, 200, h);
  }
  if (body.op === 'set') {
    const [col, id, extra] = String(body.path || '').split('/');
    if (!COLS.includes(col) || !okId(id) || extra !== undefined) return json({ error: 'chemin invalide' }, 400, h);
    const doc = body.doc;
    const raw = JSON.stringify(doc || null);
    if (!doc || typeof doc !== 'object' || raw.length > 20000) return json({ error: 'document invalide' }, 400, h);
    const key = col + '/' + id;
    if (col === 'public' || col === 'results') {
      if (!owner) return json({ error: 'organisateur seulement' }, 403, h);
      if (col === 'public') {
        const old = await env.DB.get(key, 'json');
        if (old && old.res) return json({ error: 'résultat verrouillé' }, 409, h);
        if (old && (old.sel !== doc.sel || old.match !== doc.match || old.at !== doc.at)) return json({ error: 'pronostic verrouillé' }, 409, h);
      }
    } else {
      if (!okId(body.uid) || body.uid !== id || typeof body.token !== 'string' || body.token.length < 16) return json({ error: 'joueur invalide' }, 403, h);
      const th = await sha(body.token), tk = 'tok/' + id, saved = await env.DB.get(tk);
      if (saved && saved !== th) return json({ error: 'joueur invalide' }, 403, h);
      if (!saved) await env.DB.put(tk, th);
      if (doc.uid !== id) return json({ error: 'joueur invalide' }, 403, h);
      if (typeof doc.name === 'string') doc.name = doc.name.replace(/[<>]/g, '').slice(0, 24);
    }
    await env.DB.put(key, JSON.stringify(doc));
    return json({ ok: true }, 200, h);
  }
  return json({ error: 'opération inconnue' }, 400, h);
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const h = cors(origin);
    if (req.method === 'OPTIONS') return new Response(null, { headers: h });
    if (req.method !== 'POST') return json({ error: 'POST seulement' }, 405, h);
    if (!ALLOWED.includes(origin)) return json({ error: 'origine refusée' }, 403, h);
    let body;
    try { body = await req.json(); } catch { return json({ error: 'requête invalide' }, 400, h); }
    if (new URL(req.url).pathname === '/db') return handleDb(body, env, h);
    const GROQ_KEY = env.GROQ_KEY || (env.DB ? await env.DB.get('cfg/groq') : null);
    if (!env.GEMINI_KEY && !GROQ_KEY) return json({ error: 'clé manquante' }, 500, h);
    const msgs = Array.isArray(body.messages) ? body.messages.slice(-12) : [];
    if (!msgs.length) return json({ error: 'message vide' }, 400, h);
    const images = Array.isArray(body.images) ? body.images.slice(0, 4) : [];

    const call = async (model, p) => {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 45000);
      const gc = { ...p.generationConfig };
      if (/gemini-3/.test(model)) gc.thinkingConfig = { thinkingLevel: 'low' };
      const go = q => fetch(`${API}/models/${model}:streamGenerateContent?alt=sse`, { method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY }, body: JSON.stringify(q) });
      try {
        let res = await go({ ...p, generationConfig: gc });
        if (res.status === 400 && gc.thinkingConfig) res = await go(p);
        return res;
      } catch (e) { return new Response('{}', { status: 504 }); } finally { clearTimeout(t); }
    };
    const cacheKey = typeof body.cache === 'string' && /^refresh-\d{4}-\d{2}-\d{2}$/.test(body.cache) && env.DB ? 'cache/' + body.cache : null;
    if (cacheKey) {
      const hit = await env.DB.get(cacheKey, 'json');
      if (hit && hit.text) return new Response(JSON.stringify({ t: hit.text }) + '\n' + JSON.stringify({ done: true, sources: [], model: hit.model, web: true, cached: true }) + '\n', { headers: { ...h, 'Content-Type': 'application/x-ndjson' } });
    }
    let r, model, tried = [], web = false, kind = 'gemini';

    // 1) Groq d'abord (rapide), sauf s'il y a des images à lire
    if (GROQ_KEY && !images.length) {
      const gmsgs = msgs.map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '').slice(0, 30000) }));
      const gcall = async (mdl, withWeb) => {
        const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 30000);
        const q = { model: mdl, messages: gmsgs, stream: true, temperature: 0.6, max_completion_tokens: 4000 };
        if (/gpt-oss/.test(mdl)) { q.reasoning_effort = 'low'; if (withWeb) q.tools = [{ type: 'browser_search' }]; }
        try { return await fetch('https://api.groq.com/openai/v1/chat/completions', { method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + GROQ_KEY }, body: JSON.stringify(q) }); }
        catch (e) { return new Response('{}', { status: 504 }); } finally { clearTimeout(t); }
      };
      const gm = (await listGroq(GROQ_KEY)).slice(0, 3);
      const webModels = gm.filter(m => /gpt-oss/.test(m));
      // d'abord avec recherche web (si demandée), en changeant de modèle si l'un est saturé
      if (body.web) for (const mdl of webModels) {
        model = mdl; r = await gcall(mdl, true); tried.push('groq:' + mdl + ':web:' + r.status);
        if (r.ok) { kind = 'groq'; web = true; break; }
        if (r.status === 401) break;
      }
      // sinon sans recherche web
      if (kind !== 'groq' && !(r && r.status === 401)) for (const mdl of gm) {
        model = mdl; r = await gcall(mdl, false); tried.push('groq:' + mdl + ':' + r.status);
        if (r.ok) { kind = 'groq'; web = false; break; }
        if (r.status === 401) break;
      }
    }

    // 2) Gemini en secours (et pour les images)
    if (kind !== 'groq' && env.GEMINI_KEY) {
      const contents = msgs.map((m, i) => {
        const parts = [{ text: String(m.content || '').slice(0, 60000) }];
        if (i === msgs.length - 1) for (const im of images) {
          if (im && /^image\/(jpeg|png|webp)$/.test(im.mime) && typeof im.data === 'string' && im.data.length < 4_000_000)
            parts.push({ inline_data: { mime_type: im.mime, data: im.data } });
        }
        return { role: m.role === 'assistant' ? 'model' : 'user', parts };
      });
      const payload = { contents, generationConfig: { temperature: 0.6 } };
      const models = await listModels(env.GEMINI_KEY);
      if (body.web && Date.now() > NO_WEB_UNTIL) {
        model = models[BEST % models.length]; payload.tools = [{ google_search: {} }];
        r = await call(model, payload); tried.push(model + ':web:' + r.status);
        if (r.ok) web = true; else { delete payload.tools; if (r.status === 429) NO_WEB_UNTIL = Date.now() + 3600000; }
      }
      if (!r || !r.ok) {
        for (let k = 0; k < Math.min(models.length, 3); k++) {
          model = models[(BEST + k) % models.length];
          r = await call(model, payload); tried.push(model + ':' + r.status);
          if (r.ok) { BEST = (BEST + k) % models.length; break; }
          if (!(r.status === 429 || r.status === 404 || r.status >= 500)) break;
        }
      }
    }
    if (!r) return json({ error: 'clé manquante' }, 500, h);
    if (!r.ok) {
      const data = await r.json().catch(() => ({}));
      return json({ error: r.status === 429 ? 'rate_limited' : 'gemini_error', status: r.status, tried, detail: String(((data.error || {}).message) || '').slice(0, 200) }, r.status === 429 ? 429 : 502, h);
    }

    // Réponse en direct : le texte arrive morceau par morceau (une ligne JSON par morceau).
    const enc = new TextEncoder(), dec = new TextDecoder();
    const { readable, writable } = new TransformStream();
    (async () => {
      const w = writable.getWriter(); const reader = r.body.getReader();
      let buf = '', sources = [], full = '';
      const send = o => w.write(enc.encode(JSON.stringify(o) + '\n'));
      try {
        for (;;) {
          const { done, value } = await reader.read(); if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (!line.startsWith('data:')) continue;
            const dat = line.slice(5).trim(); if (dat === '[DONE]') continue;
            let ev; try { ev = JSON.parse(dat); } catch { continue; }
            if (kind === 'groq') { const t = (((ev.choices || [])[0] || {}).delta || {}).content; if (t) { full += t; await send({ t }); } continue; }
            const cand = (ev.candidates || [])[0] || {};
            const t = ((cand.content || {}).parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
            if (t) { full += t; await send({ t }); }
            const ch = ((cand.groundingMetadata || {}).groundingChunks || []).map(c => c.web).filter(Boolean);
            if (ch.length) sources = ch.map(x => ({ title: x.title || '', url: x.uri || '' })).slice(0, 6);
          }
        }
        if (cacheKey && web && /"matches"\s*:\s*\[\s*\{/.test(full)) await env.DB.put(cacheKey, JSON.stringify({ text: full, model }), { expirationTtl: 10800 });
        await send({ done: true, sources, model, web });
      } catch (e) { await send({ error: 'coupure' }); }
      finally { await w.close(); }
    })();
    return new Response(readable, { headers: { ...h, 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache' } });
  },
};
